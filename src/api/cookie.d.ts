// The 0.7.x parser shared with Express has no bundled declarations.
declare module "cookie" {
  export function parse(header: string): Record<string, string | undefined>;
}
