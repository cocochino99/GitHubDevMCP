declare module "picomatch" {
  const picomatch: { isMatch(input: string, pattern: string, options?: { dot?: boolean; nonegate?: boolean; noext?: boolean; nobrace?: boolean }): boolean };
  export default picomatch;
}
