// The Windows CI allowance from u20 also applies to the C7 and C10 render checks.
export function browserRenderBudgetMs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): number {
  return platform === 'win32' && env['CI'] === 'true' ? 300 : 200;
}

// U27 spec §10c.1 sets the Linux gate at 300 ms and retains a 200 ms optimization target.
export function e113BudgetMs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): number {
  return platform === 'linux' ? 300 : browserRenderBudgetMs(platform, env);
}
