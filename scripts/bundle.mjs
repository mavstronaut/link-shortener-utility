// Bundle the Lambda handler entrypoints for deployment.
//
// Produces dist/redirect.lambda.js, dist/admin.lambda.js, dist/health.lambda.js
// (CommonJS, Node 22 target). The AWS SDK v3 is provided by the Lambda runtime
// so it is marked external to keep bundles small; everything else (e.g. jose)
// is bundled. Terraform's lambda_build_dir points at dist/.
import { build } from 'esbuild';

await build({
  entryPoints: [
    'src/handlers/redirect.lambda.ts',
    'src/handlers/admin.lambda.ts',
    'src/handlers/health.lambda.ts',
  ],
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  // The nodejs22.x runtime ships the AWS SDK v3; do not bundle it.
  external: ['@aws-sdk/*'],
  logLevel: 'info',
});
