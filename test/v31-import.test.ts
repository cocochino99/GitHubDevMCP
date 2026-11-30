import { describe, expect, it } from "vitest";
import { globMatch, importInput, planEntries } from "../src/v3/import";
const s="a".repeat(40), t="b".repeat(40);
const input=importInput.parse({action:"preview",source:{owner:"up",repo:"src"},source_ref:"main",target:{owner:"down",repo:"dst"},target_branch:"test",expected_head_sha:s,target_directory:"vendor/src",paths:["src"],message:"vendor"});
if(input.action!=="preview")throw new Error("fixture");
const file=(path:string,sha=s,mode="100644")=>({path,sha,mode,type:"blob",size:10});
describe("source import selection and conflict plan",()=>{
  it("supports recursive globs and preserves ancestor notices",()=>{
    expect(globMatch("src/**/*.ts","src/a.ts")).toBe(true);
    expect(globMatch("src/*.ts","src/sub/a.ts")).toBe(false);
    const result=planEntries(input,[file("src/a.ts"),file("LICENSE"),file("docs/a.md")],[]);
    expect(result.items.map(i=>i.target_path)).toEqual(["vendor/src/src/a.ts","vendor/src/LICENSE"]);
  });
  it("detects destination conflicts and unsupported source modes",()=>{
    expect(planEntries(input,[file("src/a.ts")],[file("vendor/src/src/a.ts",t)]).conflicts).toHaveLength(1);
    expect(()=>planEntries(input,[file("src/a.ts",s,"120000")],[])).toThrow();
  });
  it("retains local changes and reports upstream conflicts without deleting files",()=>{
    const first=planEntries(input,[file("src/a.ts"),file("src/b.ts"),file("src/old.ts")],[]);
    const previous={schema:1 as const,source:"up/src",source_commit:s,imported_at:"2026-11-30T00:00:00Z",license_hint:"MIT",files:first.items};
    const dst=first.items.map(i=>file(i.target_path,i.source_path==="src/a.ts"?t:i.sha));
    const next=planEntries({...input,update:true},[file("src/a.ts"),file("src/b.ts",t)],dst,previous);
    expect(next.conflicts).toHaveLength(0);
    expect(next.items.find(i=>i.source_path==="src/a.ts")?.status).toBe("adapted");
    expect(next.items.find(i=>i.source_path==="src/b.ts")?.status).toBe("copy");
    expect(next.items.find(i=>i.source_path==="src/old.ts")?.status).toBe("removed");
    const conflict=planEntries({...input,update:true},[file("src/a.ts","c".repeat(40)),file("src/b.ts")],dst,previous);
    expect(conflict.conflicts.some(i=>i.reason.includes("adaptation"))).toBe(true);
    const scoped=planEntries({...input,update:true,paths:["src/b.ts"]},[file("src/b.ts",t)],dst,previous);
    expect(scoped.items.find(i=>i.source_path==="src/a.ts")?.status).toBe("retained");
    expect(scoped.items.find(i=>i.source_path==="src/old.ts")?.status).toBe("retained");
  });
  it("preserves REUSE notices even when omitted by include globs",()=>{
    const result=planEntries({...input,include:["src/**/*.ts"]},[file("src/a.ts"),file("LICENSES/MIT.txt"),file("REUSE.toml"),file(".reuse/dep5")],[]);
    expect(result.items.map(i=>i.source_path)).toEqual(["src/a.ts","LICENSES/MIT.txt","REUSE.toml",".reuse/dep5"]);
  });
  it("accepts import-only larger blobs and rejects unsupported sizes",()=>{
    expect(planEntries(input,[{...file("src/large.bin"),size:5*1024*1024}],[]).items).toHaveLength(1);
    expect(()=>planEntries(input,[{...file("src/large.bin"),size:9*1024*1024}],[])).toThrow();
  });
  it("blocks path traversal and maps selected prefixes",()=>{
    expect(()=>globMatch("../src/**","src/a.ts")).toThrow();
    expect(planEntries({...input,mappings:[{from:"src",to:"lib"}]},[file("src/a.ts")],[]).items[0].target_path).toBe("vendor/src/lib/a.ts");
  });
});
