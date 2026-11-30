import { z } from "zod";
import pLimit from "p-limit";
import picomatch from "picomatch";
import { GitHub, type Entry, type TreeEntryInput } from "../v2/github";
import { gitBlobSha, utf8 } from "../v2/bytes";
import { ToolError, githubStatus } from "../v2/errors";
import { repository, path, sha } from "../v2/schema";
import { MAX_BLOB_BYTES } from "../v2/limits";

// Conservative import-only memory envelope, not a usage quota. Validate larger payloads on workerd before raising.
export const IMPORT_BLOB_BYTES = 8 * 1024 * 1024;
export const IMPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const branch = z.string().min(1).max(240).refine(v => !v.startsWith("refs/") && v !== "@" && !v.includes("..") && !v.includes("@{") && !/[ ~^:?*\[\\\u0000-\u001f\u007f]/u.test(v) && v.split("/").every(p => p && !p.startsWith(".") && !p.endsWith(".") && !p.endsWith(".lock")));
const selector = z.string().min(1).max(1024);
const begin = z.object({
  action: z.literal("preview"),
  source: repository, source_ref: z.string().min(1).max(256),
  target: repository, target_branch: branch, expected_head_sha: sha,
  target_directory: path,
  paths: z.array(path).optional(),
  include: z.array(selector).optional(), exclude: z.array(selector).optional(),
  mappings: z.array(z.object({ from: path, to: path }).strict()).optional(),
  conflict: z.enum(["fail", "replace"]).default("fail"),
  acknowledge_license_risk: z.boolean().default(false),
  update: z.boolean().default(false),
  message: z.string().min(1).max(4096),
}).strict();
const follow = z.object({
  action: z.enum(["status", "step", "publish", "details"]),
  job_id: z.uuid({ version: "v4" }),
  offset: z.number().int().nonnegative().optional(),
}).strict();
export const importInput = z.union([begin, follow]);
export type ImportInput = z.infer<typeof importInput>;
type Begin = z.infer<typeof begin>;
type Item = { source_path: string; target_path: string; sha: string; mode: "100644" | "100755"; size: number; target_sha: string | null; target_mode?: string; status: "copy" | "unchanged" | "adapted" | "removed" | "retained"; spdx?: string[]; source_commit?: string; imported_at?: string; staged?: boolean };
type Manifest = { schema: 1; source: string; source_commit: string; previous_source_commit?: string; imported_at: string; license_hint: string; files: Item[] };
type Job = { input: Begin; sourceCommit: string; baseTree: string; tree: string; manifestPath: string; license: string; created: string; previous?: string; items: Item[]; cursor: number; candidate?: string; published?: boolean; verified?: boolean; apiRequests: number; conflicts: { path: string; reason: string }[] };
type Storage = Pick<DurableObjectStorage, "get" | "transaction">;
type Header = Omit<Job,"items"|"conflicts"> & { pages: number; conflictPages: number; expiresAt: number };

const key = "source-import-v31";
const pageSize = 128; // bounded DO record size even with long Unicode paths
const filesPerStep = 8; // 2 requests/file plus auth/tree calls, beneath Workers Free subrequest ceiling
const permissive = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Unlicense", "CC0-1.0"]);
const licenseName = /^(?:licen[cs]e|copying|notice|copyright|authors)(?:[._-].*)?$/i;
const repoName = (r: {owner:string;repo:string}) => (r.owner + "/" + r.repo).toLowerCase();
const under = (p:string, root:string) => p === root || p.startsWith(root + "/");
function fail(code:string, message:string, details?: Record<string,unknown>): never { throw new ToolError(code,message,details); }

/** Deliberately limited, documented POSIX glob syntax: *, **, ?, no brace/negation classes. */
export function globMatch(pattern:string, name:string) {
  if (/[\\\[\]{}!()|]/u.test(pattern) || pattern.startsWith("/") || pattern.split("/").some(p=>p===".."||p==="."||!p))
    fail("invalid_glob","Use repository-relative *, ** and ? globs.");
  return name !== "" && picomatch.isMatch(name, pattern, { dot: true, nonegate: true, noext: true, nobrace: true });
}
function isNotice(p:string) { return licenseName.test(p.split("/").at(-1) ?? "") || /^LICENSES\//i.test(p) || /^(?:REUSE\.toml|\.reuse\/dep5)$/i.test(p); }
function mapped(input:Begin,p:string) {
  const rule = [...(input.mappings ?? [])].sort((a,b)=>b.from.length-a.from.length).find(m=>under(p,m.from));
  const relative = rule ? rule.to+p.slice(rule.from.length) : p;
  const dest = input.target_directory+"/"+relative;
  if(!path.safeParse(dest).success || under(dest.toLowerCase(),".github/workflows")) fail("invalid_path","Invalid or active workflow destination; import workflows under a vendor directory instead.",{path:dest});
  return dest;
}
export function selectEntries(input:Begin, entries:Entry[]) {
  const leaves=entries.filter(e=>e.path && e.type!=="tree");
  for(const p of input.paths ?? []) if(!input.update&&!leaves.some(e=>under(e.path!,p))) fail("source_not_found","Selected path has no files",{path:p});
  for(const rule of input.mappings??[]) if(!input.update&&!leaves.some(e=>under(e.path!,rule.from))) fail("source_not_found","Mapping source has no files",{path:rule.from});
  for(const g of [...(input.include??[]),...(input.exclude??[])]) globMatch(g,"");
  const selected=leaves.filter(e=>(!input.paths?.length||input.paths.some(p=>under(e.path!,p)))&&(!input.include?.length||input.include.some(g=>globMatch(g,e.path!)))&&!input.exclude?.some(g=>globMatch(g,e.path!)));
  if(!selected.length&&!input.update) fail("empty_selection","No upstream files selected.");
  const selectedPaths=new Set(selected.map(e=>e.path!));
  // Preserve root and relevant ancestor notices regardless of include/exclude.
  for(const e of leaves) {
    if(!isNotice(e.path!)) continue;
    const parent=e.path!.includes("/")?e.path!.slice(0,e.path!.lastIndexOf("/")):"";
    if(!parent||/^LICENSES\//i.test(e.path!)||/^\.reuse\/dep5$/i.test(e.path!)||selected.some(f=>under(f.path!,parent))) selectedPaths.add(e.path!);
  }
  return leaves.filter(e=>selectedPaths.has(e.path!));
}
export function planEntries(input:Begin, upstream:Entry[], target:Entry[], previous?:Manifest) {
  const targetMap=new Map(target.map(e=>[e.path,e]));
  const old=new Map(previous?.files.map(e=>[e.target_path,e])??[]);
  const items:Item[]=[]; const conflicts:Job["conflicts"]=[]; const used=new Set<string>();
  const manifestPath=input.target_directory+"/.githubdevmcp-source.json";
  for(const e of selectEntries(input,upstream)) {
    const p=e.path!; const dest=mapped(input,p);
    if(used.has(dest)||dest===manifestPath) fail("path_collision","Multiple sources map to one target or reserved manifest",{path:dest});
    used.add(dest);
    if(!path.safeParse(p).success || e.type!=="blob" || !e.sha || !sha.safeParse(e.sha).success || (e.mode!=="100644"&&e.mode!=="100755") || !Number.isSafeInteger(e.size) || e.size!<0 || e.size!>IMPORT_BLOB_BYTES)
      fail("unsupported_file","Unsupported path, symlink, gitlink or oversized blob; no publication.",{path:p,mode:e.mode,size:e.size,limit:IMPORT_BLOB_BYTES});
    const actual=targetMap.get(dest); const prior=old.get(dest);
    if(prior&&prior.source_path!==p) conflicts.push({path:dest,reason:"destination provenance belongs to a different upstream path"});
    for(let i=dest.lastIndexOf("/");i>0;i=dest.lastIndexOf("/",i-1)) {
      const parent=targetMap.get(dest.slice(0,i)); if(parent&&parent.type!=="tree") conflicts.push({path:dest,reason:"destination parent is not a directory"});
    }
    if(actual && (actual.type!=="blob"||!["100644","100755"].includes(actual.mode??""))) conflicts.push({path:dest,reason:"destination is not a regular file"});
    let status:Item["status"]="copy";
    if(actual?.sha===e.sha && actual.mode===e.mode) status="unchanged";
    else if(prior) {
      if(!actual || actual.sha!==prior.sha || actual.mode!==prior.mode) {
        if(actual&&prior.sha===e.sha&&prior.mode===e.mode) status="adapted";
        else conflicts.push({path:dest,reason:"local adaptation conflicts with upstream change or local deletion"});
      }
    } else if(actual && (input.update||input.conflict!=="replace")) conflicts.push({path:dest,reason:"existing destination differs"});
    items.push({source_path:p,target_path:dest,sha:e.sha,mode:e.mode,size:e.size!,target_sha:actual?.sha??null,target_mode:actual?.mode,status,spdx:prior?.sha===e.sha?prior.spdx:undefined,source_commit:prior?.sha===e.sha?prior.source_commit??previous?.source_commit:undefined,imported_at:prior?.sha===e.sha?prior.imported_at??previous?.imported_at:undefined});
  }
  const allPaths=new Set([...used,manifestPath]);
  for(const dest of allPaths) for(let i=dest.lastIndexOf("/");i>0;i=dest.lastIndexOf("/",i-1)) if(allPaths.has(dest.slice(0,i))) fail("path_collision","Mapped file is an ancestor of another file",{path:dest.slice(0,i)});
  for(const prior of previous?.files??[]) if(!used.has(prior.target_path)) {
    const actual=targetMap.get(prior.target_path);
    const inScope=(!input.paths?.length||input.paths.some(p=>under(prior.source_path,p)))&&(!input.include?.length||input.include.some(g=>globMatch(g,prior.source_path)))&&!input.exclude?.some(g=>globMatch(g,prior.source_path));
    const removed=inScope&&!upstream.some(e=>e.path===prior.source_path);
    items.push({...prior,source_commit:prior.source_commit??previous?.source_commit,imported_at:prior.imported_at??previous?.imported_at,status:removed?"removed":"retained",target_sha:actual?.sha??null,target_mode:actual?.mode});
  }
  return {items,conflicts,manifestPath};
}
function summary(job:Job) {
  const counts={copy:0,unchanged:0,adapted:0,removed:0,retained:0};
  const removed=new Map(job.items.filter(i=>i.status==="removed").map(i=>[i.sha,i.source_path]));
  const renameCandidates=job.items.filter(i=>i.status==="copy"&&removed.has(i.sha)).slice(0,20).map(i=>({from:removed.get(i.sha),to:i.source_path}));
  let bytes=0; for(const item of job.items){counts[item.status]++;if(item.status==="copy")bytes+=item.size;}
  return {source:repoName(job.input.source),source_commit:job.sourceCommit,target:repoName(job.input.target),branch:job.input.target_branch,target_directory:job.input.target_directory,expected_head_sha:job.input.expected_head_sha,license_hint:job.license,files:job.items.length,counts,rename_candidates:renameCandidates,transfer_bytes:bytes,processed:job.cursor,staged_blobs:job.items.filter(i=>i.staged).length,conflict_count:job.conflicts.length,conflicts:job.conflicts.slice(0,20),manifest:job.manifestPath,candidate_sha:job.candidate,publication:job.published?"confirmed":"not_confirmed",verified:job.verified??false,api_requests:job.apiRequests,source_bytes_returned:0};
}
// Atomic header + dirty pages checkpoint. All pages are immutable in length for one job.
const pageKey=(kind:string,n:number)=>key+":"+kind+":"+n;
async function load(storage:Storage):Promise<Job|undefined> {
  const header=await storage.get<Header|Job>(key);
  if(!header) return;
  if("items" in header) return header; // candidate-version migration
  if(header.expiresAt<=Date.now()) return;
  const {pages,conflictPages,expiresAt:_,...rest}=header;
  const readPages=async<T>(kind:string,count:number):Promise<T[]>=>{
    const rows:T[]=[];
    for(let offset=0;offset<count;offset+=64) {
      const keys=Array.from({length:Math.min(64,count-offset)},(_,n)=>pageKey(kind,offset+n));
      const values=await storage.get<T[]>(keys);
      for(const k of keys) {const value=values.get(k);if(!value) fail("import_state_missing","Import checkpoint page missing; start a new preview.");rows.push(...value);}
    }
    return rows;
  };
  return {...rest,items:await readPages<Item>("items",pages),conflicts:await readPages<Job["conflicts"][number]>("conflicts",conflictPages)};
}
async function save(storage:Storage,job:Job,dirty?:{start:number;end:number}) {
  const {items,conflicts,...rest}=job;
  const pages=Math.ceil(items.length/pageSize),conflictPages=Math.ceil(conflicts.length/pageSize);
  const expiresAt=Date.now()+IMPORT_TTL_MS;
  await storage.transaction(async txn=>{
    const previous=await txn.get<Header|Job>(key);
    const full=!previous||"items" in previous||!dirty;
    const start=full?0:Math.floor(dirty.start/pageSize),end=full?pages:Math.ceil(dirty.end/pageSize);
    for(let i=start;i<end;i++) await txn.put(pageKey("items",i),items.slice(i*pageSize,(i+1)*pageSize));
    if(full) for(let i=0;i<conflictPages;i++) await txn.put(pageKey("conflicts",i),conflicts.slice(i*pageSize,(i+1)*pageSize));
    await txn.put(key,{...rest,pages,conflictPages,expiresAt} satisfies Header);
    await txn.setAlarm(expiresAt);
  });
}
export async function importExpiry(storage:Pick<DurableObjectStorage,"get">) {
  const current=await storage.get<Header|Job>(key);
  return current&&"expiresAt" in current?current.expiresAt:undefined;
}
async function scopedSource(git:GitHub,snapshot:ReturnType<GitHub["snapshotFromCommit"]>,paths?:string[]):Promise<Entry[]> {
  if(!paths?.length) return git.tree(snapshot.tree,true);
  const result=new Map<string,Entry>();
  const remember=(e:Entry,p:string)=>result.set(p,{...e,path:p});
  const roots=await git.tree(snapshot.tree,false);
  for(const e of roots) {
    if(!e.path) continue;
    if(e.type==="tree"&&e.sha&&/^(LICENSES|\.reuse)$/i.test(e.path)) for(const child of await git.tree(e.sha,true)) if(child.path&&isNotice(e.path+"/"+child.path)) remember(child,e.path+"/"+child.path);
  }
  for(const root of paths) {
    const components=root.split("/");
    for(let n=0;n<components.length;n++) {
      const parent=components.slice(0,n).join("/");
      const e=parent?await snapshot.entry(parent):undefined;
      if(parent&&(!e?.sha||e.type!=="tree")) break;
      const children=await git.tree(e?.sha??snapshot.tree,false);
      for(const child of children) if(child.path&&isNotice(child.path)) remember(child,parent?parent+"/"+child.path:child.path);
    }
    const entry=await snapshot.entry(root);
    if(!entry) continue;
    remember(entry,root);
    if(entry.type==="tree"&&entry.sha) for(const child of await git.tree(entry.sha,true)) if(child.path) remember(child,root+"/"+child.path);
  }
  return [...result.values()];
}
async function scopedTarget(git:GitHub,snapshot:ReturnType<GitHub["snapshotFromCommit"]>,directory:string):Promise<Entry[]> {
  const ancestors:Entry[]=[];
  const parts=directory.split("/");
  for(let n=1;n<=parts.length;n++) {
    const name=parts.slice(0,n).join("/");
    const entry=await snapshot.entry(name);
    if(!entry) return ancestors;
    if(entry.type!=="tree"||!entry.sha) fail("path_collision","Destination directory has a non-directory ancestor",{path:name});
    ancestors.push({...entry,path:name});
  }
  const root=ancestors.at(-1)!;
  return [...ancestors,...(await git.tree(root.sha!,true)).map(e=>({...e,path:directory+"/"+e.path}))];
}
function gitPair(input:Begin,token:string) {
  return {source:new GitHub(input.source,token,{requestBudget:20}),target:new GitHub(input.target,token,{requestBudget:24})};
}
async function authorize(input:Begin,source:GitHub,target:GitHub) {
  // Fresh permission checks each resumed step; never reuse a cached private-repo authorization.
  const src=(await source.octokit.rest.repos.get(input.source)).data;
  const dst=(await target.octokit.rest.repos.get(input.target)).data;
  if(src.private || src.visibility!=="public") fail("private_source_unsupported","This source-import release accepts public upstream repositories only.");
  if(!dst.permissions?.push && !dst.permissions?.admin && !dst.permissions?.maintain) fail("target_permission","Target repository write access could not be established.");
  return {src,dst};
}
export async function runImport(storage:Storage,input:ImportInput,token:string) {
  let job=await load(storage);
  if(input.action==="preview") {
    if(job) return summary(job);
    const {source,target}=gitPair(input,token);
    await authorize(input,source,target);
    const head=await target.head(input.target_branch);
    if(head!==input.expected_head_sha) fail("head_conflict","Target branch changed",{head_sha:head});
    const upstream=await source.snapshot(input.source_ref); const downstream=await target.snapshot(head);
    const entries=await scopedSource(source,upstream,input.paths); const destEntries=await scopedTarget(target,downstream,input.target_directory);
    const manifestPath=input.target_directory+"/.githubdevmcp-source.json";
    const existing=destEntries.find(e=>e.path===manifestPath);
    let previous:Manifest|undefined;
    if(input.update) {
      if(!existing?.sha||existing.type!=="blob"||existing.mode!=="100644") fail("manifest_required","A regular existing provenance manifest is required for update.");
      const bytes=await target.blob(existing.sha,existing.size,IMPORT_BLOB_BYTES);
      if(await gitBlobSha(bytes)!==existing.sha) fail("blob_integrity","Existing provenance manifest hash mismatch.");
      const parsed=JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
      if(parsed.schema!==1||parsed.source!==repoName(input.source)||!sha.safeParse(parsed.source_commit).success||!Array.isArray(parsed.files)||parsed.files.some(f=>!path.safeParse(f.source_path).success||!path.safeParse(f.target_path).success||!under(f.target_path,input.target_directory)||!sha.safeParse(f.sha).success||!["100644","100755"].includes(f.mode))) fail("manifest_invalid","Existing provenance does not match the requested source and scope.");
      previous=parsed;
    } else if(existing) fail("manifest_exists","Use update=true to preserve provenance history.");
    // GitHub Licensee detection on the pinned ref, not default-branch metadata.
    let license="NOASSERTION",licensePath:string|undefined,licenseSha:string|undefined;
    try {
      const detected=(await source.octokit.rest.licenses.getForRepo({...input.source,ref:upstream.commit})).data;
      license=detected.license?.spdx_id??"NOASSERTION";licensePath=detected.path;licenseSha=detected.sha;
    } catch(error) {if(githubStatus(error)!==404) throw error;}
    const plan=planEntries(input,entries,destEntries,previous);
    const hasNotice=plan.items.some(f=>f.status!=="removed"&&f.source_path===licensePath&&f.sha===licenseSha);
    if((!permissive.has(license)||!hasNotice)&&!input.acknowledge_license_risk) fail("license_review_required","Review pinned notices and license obligations before acknowledging risk.",{license_hint:license,notice_present:hasNotice,source_commit:upstream.commit});
    job={input,sourceCommit:upstream.commit,baseTree:downstream.tree,tree:downstream.tree,manifestPath:plan.manifestPath,license,created:new Date().toISOString(),previous:previous?.source_commit,items:plan.items,cursor:0,apiRequests:(await source.stats()).api_requests+(await target.stats()).api_requests,conflicts:plan.conflicts};
    await save(storage,job);
    return summary(job);
  }
  if(!job) fail("import_not_found","Import job not found for this authenticated client.");
  const {source,target}=gitPair(job.input,token);
  const {dst}=await authorize(job.input,source,target);
  if(input.action==="status") {
    if(job.candidate&&!job.verified&&await target.contains(await target.head(job.input.target_branch),job.candidate)===true) {job.published=true;job.verified=true;await save(storage,job,{start:0,end:0});}
    return summary(job);
  }
  if(input.action==="details") { const offset=input.offset??0; return {...summary(job),items:job.items.slice(offset,offset+30),next_offset:offset+30<job.items.length?offset+30:null}; }
  if(job.conflicts.length) fail("import_conflict","Resolve preview conflicts and start a new job.",{conflicts:job.conflicts.slice(0,30),count:job.conflicts.length});
  if(job.published&&job.verified) return summary(job);
  const head=await target.head(job.input.target_branch);
  if(job.candidate && await target.contains(head,job.candidate)===true) {
    job.published=true; job.verified=true; await save(storage,job,{start:0,end:0}); return summary(job);
  }
  if(head!==job.input.expected_head_sha) fail("head_conflict","Target branch changed; start a new preview.",{head_sha:head,candidate_sha:job.candidate});
  if(input.action==="step") {
    if(job.candidate || job.cursor>=job.items.length) return summary(job);
    const batch=job.items.slice(job.cursor,job.cursor+filesPerStep);
    const limit=pLimit(batch.some(i=>i.size>MAX_BLOB_BYTES)?1:2);
    const outcomes=await Promise.allSettled(batch.map(item=>limit(async():Promise<TreeEntryInput|null>=>{
      if(item.status==="removed"||item.status==="retained") return null;
      if(item.staged&&item.status==="copy") return {path:item.target_path,mode:item.mode,type:"blob",sha:item.sha};
      if(item.status!=="copy"&&item.spdx!==undefined) return null;
      const bytes=await source.blob(item.sha,item.size,IMPORT_BLOB_BYTES);
      if(await gitBlobSha(bytes)!==item.sha) fail("blob_integrity","Source Git blob does not match its tree SHA.",{path:item.source_path});
      const header=new TextDecoder().decode(bytes.subarray(0,8192));
      if(header.startsWith("version https://git-lfs.github.com/spec/v1")) fail("unsupported_lfs","Git LFS object transfer is not supported; pointer was not published.",{path:item.source_path});
      item.spdx=[...new Set(Array.from(header.matchAll(/SPDX-License-Identifier:\s*([^\r\n*]+)/g),m=>m[1].trim().replace(/[^A-Za-z0-9.+()\- ]/g,"?").slice(0,256)))].slice(0,16);
      if(item.status!=="copy") return null;
      await target.createBlob(bytes,item.sha);
      item.staged=true;
      return {path:item.target_path,mode:item.mode,type:"blob",sha:item.sha};
    })));
    const rejected=outcomes.find(o=>o.status==="rejected");
    const checkpoint={start:job.cursor,end:job.cursor+batch.length};
    // Successful blob writes survive a sibling failure or a tree mutation failure.
    job.apiRequests+=(await source.stats()).api_requests+(await target.stats()).api_requests;
    await save(storage,job,checkpoint);
    if(rejected?.status==="rejected") throw rejected.reason;
    const nonNull=outcomes.flatMap(o=>o.status==="fulfilled"&&o.value?[o.value]:[]);
    if(nonNull.length) {const before=(await target.stats()).api_requests;job.tree=await target.createTree(job.tree,nonNull);job.apiRequests+=(await target.stats()).api_requests-before;}
    job.cursor+=batch.length;
    await save(storage,job,checkpoint);
    return summary(job);
  }
  if(job.cursor!==job.items.length) fail("import_incomplete","Continue step until processed equals files.");
  if(!job.candidate) {
    const risky=job.items.filter(i=>i.status!=="removed"&&i.status!=="retained"&&i.spdx?.some(id=>!permissive.has(id)));
    if(risky.length&&!job.input.acknowledge_license_risk) fail("license_review_required","File-level SPDX expressions require review; start a preview with explicit risk acknowledgement.",{paths:risky.slice(0,20).map(i=>({path:i.source_path,spdx:i.spdx})),count:risky.length});
    const manifest:Manifest={schema:1,source:repoName(job.input.source),source_commit:job.sourceCommit,previous_source_commit:job.previous,imported_at:job.created,license_hint:job.license,files:job.items.map(({staged:_,...i})=>({...i,source_commit:i.source_commit??job.sourceCommit,imported_at:i.imported_at??job.created}))};
    const bytes=utf8.encode(JSON.stringify(manifest)+"\n");
    if(bytes.length>IMPORT_BLOB_BYTES) fail("manifest_too_large","Provenance exceeds current import blob envelope; use separate managed directories.",{limit:IMPORT_BLOB_BYTES});
    const manifestSha=await gitBlobSha(bytes);
    await target.createBlob(bytes,manifestSha);
    job.tree=await target.createTree(job.tree,[{path:job.manifestPath,type:"blob",mode:"100644",sha:manifestSha}]);
    const tree=new Map((await scopedTarget(target,target.snapshotFromCommit({sha:job.input.expected_head_sha,tree:{sha:job.tree}}),job.input.target_directory)).map(e=>[e.path,e]));
    for(const item of job.items) {
      const actual=tree.get(item.target_path);
      const expected=item.status==="copy"||item.status==="unchanged"?item.sha:item.target_sha;
      const mode=item.status==="copy"||item.status==="unchanged"?item.mode:item.target_mode;
      if((actual?.sha??null)!==expected || (expected!==null&&actual?.mode!==mode)) fail("verification_failed","Candidate tree differs from the import plan.",{path:item.target_path});
    }
    if(tree.get(job.manifestPath)?.sha!==manifestSha) fail("verification_failed","Candidate provenance mismatch.");
    job.candidate=await target.createCommitFromTree(job.input.expected_head_sha,job.input.message,job.tree);
    const commit=await target.commitFresh(job.candidate);
    if(commit.sha!==job.candidate||commit.tree.sha!==job.tree||commit.parents.length!==1||commit.parents[0].sha!==job.input.expected_head_sha) fail("verification_failed","Candidate commit parent/tree mismatch.");
    // Persist candidate before mutation: an ambiguous network result can be recovered without duplicate commits.
    await save(storage,job,{start:0,end:0});
  }
  await target.publish(dst.node_id,job.input.target_branch,job.input.expected_head_sha,job.candidate);
  job.published=true;
  const remoteHead=await target.head(job.input.target_branch);
  job.verified=await target.contains(remoteHead,job.candidate)===true;
  job.apiRequests+=(await source.stats()).api_requests+(await target.stats()).api_requests;
  await save(storage,job,{start:0,end:0});
  return summary(job);
}
