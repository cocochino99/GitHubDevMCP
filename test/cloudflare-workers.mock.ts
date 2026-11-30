// Node-only baseline tests don't instantiate Durable Objects. The workerd
// integration tests load the actual Cloudflare module from the Wrangler build.
export class DurableObject {}
