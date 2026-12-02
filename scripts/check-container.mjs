import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { checkVendorDockerfiles } from './ci/review-ci/security-vendor-docker-contract.mjs';

const policyPath = 'ops/security/container-release-policy.json';
const packagePath = 'package.json';
const policy = JSON.parse(readFileSync(policyPath, 'utf8'));
const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
const violations = [...checkVendorDockerfiles()];

if (policy.schemaVersion !== 1) {
  violations.push(`${policyPath}: schemaVersion must be 1`);
}

if (!policy.dockerfile || !existsSync(policy.dockerfile)) {
  violations.push(`${policyPath}: dockerfile must reference an existing Dockerfile`);
}

if (!policy.dockerignore || !existsSync(policy.dockerignore)) {
  violations.push(`${policyPath}: dockerignore must reference an existing .dockerignore`);
}

const dockerfile = policy.dockerfile && existsSync(policy.dockerfile) ? readFileSync(policy.dockerfile, 'utf8') : '';
const dockerignore = policy.dockerignore && existsSync(policy.dockerignore) ? readFileSync(policy.dockerignore, 'utf8') : '';

if (/FROM\s+.*:latest\b/i.test(dockerfile)) {
  violations.push(`${policy.dockerfile}: base image must not use latest tag`);
}

if (!/^FROM node:24\.22\.3-bookworm-slim AS app\s*$/m.test(dockerfile)) {
  violations.push(`${policy.dockerfile}: app stage must use the selected Node 24.22.3 runtime`);
}

for (const required of ['npm ci', 'npm run prisma:generate', 'npm run build', 'ARG SERVICE=', 'USER node']) {
  if (!dockerfile.includes(required)) {
    violations.push(`${policy.dockerfile}: missing required container build/runtime marker "${required}"`);
  }
}

// A root-owned checkout may have umask 077. npm runs as node in daily-runner,
// so the manifests must be readable independently of build-context modes.
if (!/^COPY --chmod=0644 package\.json package-lock\.json \.\/\s*$/m.test(dockerfile)) {
  violations.push(`${policy.dockerfile}: copy npm manifests with explicit non-root-readable modes`);
}

const npmCiIndex = dockerfile.indexOf('RUN npm ci');
const nodeEnvIndex = dockerfile.indexOf('ENV NODE_ENV=production');
const buildIndex = dockerfile.indexOf('npm run build');
if (npmCiIndex === -1 || nodeEnvIndex === -1 || buildIndex === -1) {
  violations.push(`${policy.dockerfile}: must install, build, then set production NODE_ENV`);
} else if (nodeEnvIndex < npmCiIndex || nodeEnvIndex < buildIndex) {
  violations.push(
    `${policy.dockerfile}: NODE_ENV=production must be set after npm ci/build because MVP runtime uses ts-node and Prisma CLI`,
  );
}

for (const ignored of ['.git', 'node_modules', 'dist', 'coverage']) {
  if (!dockerignore.split(/\r?\n/).includes(ignored)) {
    violations.push(`${policy.dockerignore}: must ignore ${ignored}`);
  }
}

for (const service of policy.supportedServices ?? []) {
  const scriptName = `start:${service}`;
  if (!packageJson.scripts?.[scriptName]) {
    violations.push(`${policyPath}: supported service "${service}" references missing npm script "${scriptName}"`);
  }
}

for (const [field, required] of Object.entries(policy.requiredEvidence ?? {})) {
  if (required !== true) {
    violations.push(`${policyPath}: requiredEvidence.${field} must be true`);
  }
}

if (!policy.releaseEvidenceContract || !existsSync(policy.releaseEvidenceContract)) {
  violations.push(`${policyPath}: releaseEvidenceContract must reference an existing contract`);
}

if (typeof policy.notes !== 'string' || !policy.notes.includes('MVP image')) {
  violations.push(`${policyPath}: notes must document the current MVP image limitation`);
}

if (!String(packageJson.scripts?.verify ?? '').includes('check:container')) {
  violations.push(`${packagePath}: npm run verify must include check:container`);
}

if (violations.length > 0) {
  console.error(violations.join('\n'));
  process.exit(1);
}

execFileSync('python3', ['ops/deploy/runtime-source-permissions.test.py', '--local'], {
  stdio: 'inherit',
});
console.log('Container release contract OK');
