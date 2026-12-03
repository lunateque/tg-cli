import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AppError, ExitCode, normalizeError, sanitizeErrorMessage } from "../src/errors.js";
import { isValidSessionString, readSessionFile, writeSessionFileAtomic } from "../src/session.js";

describe("errors", () => {
  it("sanitizes session strings and 32/64-char hex secrets", () => {
    const fakeSession = `1${"A".repeat(200)}==`;
    const fakeHash = "0123456789abcdef0123456789abcdef";
    const cleaned = sanitizeErrorMessage(`Failed with ${fakeSession} and hash ${fakeHash}`);
    assert.ok(!cleaned.includes(fakeSession));
    assert.ok(!cleaned.includes(fakeHash));
    assert.ok(cleaned.includes("[REDACTED_SESSION]"));
    assert.ok(cleaned.includes("[REDACTED]"));
  });

  it("maps Telegram FloodWait, auth, and not-found errors to semantic exit codes", () => {
    const flood = normalizeError({ message: "FLOOD_WAIT_42", seconds: 42 });
    assert.equal(flood.code, "RATE_LIMITED");
    assert.equal(flood.exitCode, ExitCode.RATE_LIMIT);
    assert.equal(flood.details?.retryAfterSeconds, 42);

    const auth = normalizeError({
      errorMessage: "AUTH_KEY_UNREGISTERED",
      message: "AUTH_KEY_UNREGISTERED",
    });
    assert.equal(auth.code, "AUTH_REQUIRED");
    assert.equal(auth.exitCode, ExitCode.AUTH);

    const notFound = normalizeError(
      new Error("Could not find the input entity for PeerChannel(123)"),
    );
    assert.equal(notFound.code, "NOT_FOUND");
    assert.equal(notFound.exitCode, ExitCode.NOT_FOUND);

    const passthrough = new AppError("FILE_EXISTS", "exists", ExitCode.NOT_FOUND);
    assert.strictEqual(normalizeError(passthrough), passthrough);
  });
});

describe("session storage", () => {
  it("writes and reads a valid StringSession atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-cli-session-test-"));
    try {
      const filePath = join(dir, "nested", "session");
      assert.equal(await readSessionFile(filePath), null);

      const sampleSession = `1${"B".repeat(180)}=`;
      assert.equal(isValidSessionString(sampleSession), true);

      await writeSessionFileAtomic(filePath, sampleSession);
      assert.equal(await readSessionFile(filePath), sampleSession);

      // Corrupt session should fail with AUTH_REQUIRED.
      await writeFile(filePath, "not valid session with spaces!", "utf8");
      await assert.rejects(
        () => readSessionFile(filePath),
        (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.AUTH,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
