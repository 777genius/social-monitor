import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type LockedProcess = {
  child: ChildProcess;
  completion: Promise<{ code: number | null; stderr: string }>;
};

describe("reader-summary common date lock", () => {
  let directory: string;
  let processes: LockedProcess[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "reader-summary-date-lock-"));
    processes = [];
  });

  afterEach(async () => {
    for (const { child } of processes) {
      if (child.stdin?.writable) child.stdin.end("release\n");
    }
    await Promise.all(processes.map(({ completion }) => completion));
    rmSync(directory, { recursive: true, force: true });
  });

  it("excludes a migration from a same-date daily subprocess", async () => {
    const daily = startLocked({
      date: "2026-08-01",
      name: "daily",
      holdUntilReleased: true,
      global: false,
    });
    await waitFor(join(directory, "daily.started"));
    const blocked = startLocked({
      date: "2026-08-01",
      name: "blocked-migration",
      holdUntilReleased: false,
      global: true,
      waitSeconds: 0,
    });

    const denied = await blocked.completion;
    expect(denied.code).toBe(75);
    expect(denied.stderr).toContain("timed out for 2026-08-01");
    expect(existsSync(join(directory, "blocked-migration.started"))).toBe(false);
    expect(existsSync(join(directory, "blocked-migration.token"))).toBe(false);
    expect(existsSync(join(directory, "daily.done"))).toBe(false);

    daily.child.stdin?.end("release\n");
    expect(await daily.completion).toEqual({ code: 0, stderr: "" });
    const migration = startLocked({
      date: "2026-08-01",
      name: "migration",
      holdUntilReleased: false,
      global: true,
    });
    expect(await migration.completion).toEqual({ code: 0, stderr: "" });

    expect(readFileSync(join(directory, "daily.token"), "utf8").trim()).toBe(
      "reader-summary-date:2026-08-01:1",
    );
    expect(
      readFileSync(join(directory, "migration.token"), "utf8").trim(),
    ).toBe("reader-summary-date:2026-08-01:2");
  });

  it("uses the actual daily-run admission lock to isolate shared outputs", async () => {
    const daily = startLocked({
      date: "2026-08-01",
      name: "daily-global",
      holdUntilReleased: true,
      global: true,
    });
    await waitFor(join(directory, "daily-global.started"));
    const blocked = startLocked({
      date: "2026-08-02",
      name: "blocked-migration-global",
      holdUntilReleased: false,
      global: true,
      waitSeconds: 0,
    });

    const denied = await blocked.completion;
    expect(denied.code).toBe(75);
    expect(denied.stderr).toContain("timed out waiting for daily-run.lock");
    expect(
      existsSync(join(directory, "blocked-migration-global.started")),
    ).toBe(false);
    expect(
      existsSync(join(directory, "blocked-migration-global.token")),
    ).toBe(false);
    expect(existsSync(join(directory, "daily-global.done"))).toBe(false);

    daily.child.stdin?.end("release\n");
    expect(await daily.completion).toEqual({ code: 0, stderr: "" });
    const migration = startLocked({
      date: "2026-08-02",
      name: "migration-global",
      holdUntilReleased: false,
      global: true,
    });
    expect(await migration.completion).toEqual({ code: 0, stderr: "" });
    expect(
      readFileSync(join(directory, "migration-global.token"), "utf8").trim(),
    ).toBe("reader-summary-date:2026-08-02:1");
  });

  it("fails closed unless migration lock witnesses resolve to the same inode", () => {
    const global = join(directory, "daily-run.lock");
    const dateLocks = join(directory, "date-locks");
    const fences = join(directory, "fences");
    mkdirSync(dateLocks);
    mkdirSync(fences);
    writeFileSync(global, "");
    const run = (canonicalGlobal: string) => spawnSync("bash", [
      lockScript(), "--date", "2026-08-01",
      "--date-lock-dir", dateLocks, "--fence-dir", fences,
      "--global-lock", global, "--require-preexisting-authority",
      "--canonical-global-lock", canonicalGlobal,
      "--canonical-date-lock-dir", dateLocks,
      "--canonical-fence-dir", fences,
      "--wait-seconds", "1", "--", "bash", "-c", "true",
    ]);
    expect(run(global).status).toBe(0);
    const typo = join(directory, "daily-run-typo.lock");
    writeFileSync(typo, "");
    const mismatch = run(typo);
    expect(mismatch.status).toBe(76);
    expect(String(mismatch.stderr)).toContain("identity mismatch");

    const otherDateLocks = join(directory, "other-date-locks");
    mkdirSync(otherDateLocks);
    const directoryMismatch = spawnSync("bash", [
      lockScript(), "--date", "2026-08-01",
      "--date-lock-dir", dateLocks, "--fence-dir", fences,
      "--global-lock", global, "--require-preexisting-authority",
      "--canonical-global-lock", global,
      "--canonical-date-lock-dir", otherDateLocks,
      "--canonical-fence-dir", fences,
      "--wait-seconds", "1", "--", "bash", "-c", "true",
    ]);
    expect(directoryMismatch.status).toBe(76);
    expect(String(directoryMismatch.stderr)).toContain("identity mismatch");
  });

  it("rejects symlinked canonical lock authority without following it", () => {
    const global = join(directory, "daily-run.lock");
    const linkedGlobal = join(directory, "daily-run-linked.lock");
    const dateLocks = join(directory, "date-locks");
    const fences = join(directory, "fences");
    mkdirSync(dateLocks);
    mkdirSync(fences);
    writeFileSync(global, "sentinel");
    symlinkSync(global, linkedGlobal);

    const result = spawnSync("bash", [
      lockScript(), "--date", "2026-08-01",
      "--date-lock-dir", dateLocks, "--fence-dir", fences,
      "--global-lock", linkedGlobal, "--require-preexisting-authority",
      "--canonical-global-lock", global,
      "--canonical-date-lock-dir", dateLocks,
      "--canonical-fence-dir", fences,
      "--wait-seconds", "1", "--", "bash", "-c", "true",
    ]);

    expect(result.status).toBe(76);
    expect(String(result.stderr)).toContain("cannot be a symlink");
    expect(readFileSync(global, "utf8")).toBe("sentinel");
  });

  it("writes a token through an explicitly inherited directory descriptor", () => {
    const descriptor = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY,
    );
    try {
      const result = spawnSync("bash", [
        lockScript(), "--date", "2026-08-01",
        "--date-lock-dir", join(directory, "date-locks"),
        "--fence-dir", join(directory, "fences"),
        "--wait-seconds", "1",
        "--token-output", "/proc/self/fd/3/inherited.token",
        "--", "bash", "-c", "true",
      ], { stdio: ["ignore", "pipe", "pipe", descriptor] });

      expect(result.status).toBe(0);
      expect(readFileSync(join(directory, "inherited.token"), "utf8").trim())
        .toBe("reader-summary-date:2026-08-01:1");
    } finally {
      closeSync(descriptor);
    }
  });

  const startLocked = (input: {
    date: string;
    name: string;
    holdUntilReleased: boolean;
    global: boolean;
    waitSeconds?: number;
  }): LockedProcess => {
    const args = [
      lockScript(),
      "--date", input.date,
      "--date-lock-dir", join(directory, "date-locks"),
      "--fence-dir", join(directory, "fences"),
      "--wait-seconds", String(input.waitSeconds ?? 5),
      "--token-output", join(directory, `${input.name}.token`),
      ...(input.global
        ? ["--global-lock", join(directory, "daily-run.lock")]
        : []),
      "--",
      "bash",
      "-c",
      [
        'printf started > "$1"',
        ...(input.holdUntilReleased
          ? ['IFS= read -r -t 5 release && [[ "$release" == release ]] || exit 1']
          : []),
        'printf done > "$2"',
      ].join("; "),
      "--",
      join(directory, `${input.name}.started`),
      join(directory, `${input.name}.done`),
    ];
    const child = spawn("bash", args, {
      stdio: "pipe",
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    const running = { child, completion: completed(child) };
    processes.push(running);
    return running;
  };
});

const lockScript = (): string => resolve(
  process.cwd(),
  "ops/deploy/production-runtime/reader-summary-date-lock.sh",
);

const completed = (
  child: ChildProcess,
): LockedProcess["completion"] =>
  new Promise((resolveDone) => {
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.stdin?.once("error", (error: Error) => {
      stderr += error.message;
    });
    child.once("error", (error) => {
      resolveDone({ code: null, stderr: error.message });
    });
    child.once("close", (code) => {
      resolveDone({ code, stderr });
    });
  });

const waitFor = async (path: string): Promise<void> => {
  const deadline = Date.now() + 2_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
};
