import { readFileSync } from 'node:fs';

const stage = [
  'FROM python:3.13-slim@sha256:ae14d4ce8771606477a81446e7ef429edd6762305fc50c84507c1041fa8285d1 AS security-vendor-verification',
  'WORKDIR /app',
  'COPY package.json package-lock.json ./',
  'COPY vendor ./vendor',
  'COPY scripts/rebuild-security-vendors.py ./scripts/rebuild-security-vendors.py',
  'RUN --network=none python3 scripts/rebuild-security-vendors.py && touch /security-vendor-verified',
].join('\n');
const link = 'COPY --from=security-vendor-verification /security-vendor-verified /security-vendor-verified';

export function vendorDockerViolations(source) {
  const errors = [];
  const lines = source.split('\n');
  const app = lines.findIndex((line) => /^FROM node:.* AS app$/u.test(line));
  const npm = lines.findIndex((line) => line === 'RUN npm ci');
  const links = lines.flatMap((line, index) => line === link ? [index] : []);
  if (!source.includes(stage) || app < 0 || source.indexOf(stage) > source.indexOf(lines[app]) ||
      lines.filter((line) => line === 'RUN npm ci').length !== 1 || links.length !== 1 ||
      links[0] <= app || links[0] !== npm - 1 ||
      !lines.slice(app, npm).includes('COPY --chmod=0644 package.json package-lock.json ./') ||
      !lines.slice(app, npm).includes('COPY vendor ./vendor')) {
    errors.push('digest-pinned security vendor verification must precede npm ci in the app build graph');
  }
  return errors;
}

export function checkVendorDockerfiles() {
  return ['Dockerfile', 'ops/nomad/api.Dockerfile'].flatMap((path) =>
    vendorDockerViolations(readFileSync(path, 'utf8')).map((error) => `${path}: ${error}`));
}
