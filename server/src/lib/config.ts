/** Refuse to start in production with missing or weak secrets; a bad config should fail at boot, not at the first login. */
export function checkProductionConfig(env = process.env) {
  if (env.NODE_ENV !== 'production') return;
  const problems: string[] = [];
  const strong = (name: string) => {
    const v = env[name] ?? '';
    if (v.length < 32 || /change-me|long-random|another-long/.test(v)) problems.push(`${name} must be a random string of at least 32 characters`);
  };
  strong('JWT_SECRET');
  strong('TOKEN_ENCRYPTION_KEY');
  for (const name of ['DATABASE_URL', 'REDIS_URL', 'PUBLIC_URL', 'WEB_URL']) if (!env[name]) problems.push(`${name} is not set`);
  if (problems.length) throw new Error(`Invalid production configuration:\n- ${problems.join('\n- ')}`);
}

/** Opt-in features, all off unless set to "true" in the environment. */
export const features = (env = process.env) => ({
  taint: env.FEATURE_TAINT === 'true',
  dryRun: env.FEATURE_DRY_RUN === 'true',
  replay: env.FEATURE_REPLAY === 'true',
});

/** A pipeline's own taint policy wins; otherwise FEATURE_TAINT turns it on with "approve". Null means off. */
export function taintPolicyFor(pipelinePolicy: string | null | undefined, env = process.env): 'allow' | 'approve' | 'block' | null {
  if (pipelinePolicy === 'allow' || pipelinePolicy === 'approve' || pipelinePolicy === 'block') return pipelinePolicy;
  return features(env).taint ? 'approve' : null;
}
