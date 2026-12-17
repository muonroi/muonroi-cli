import { afterEach, describe, expect, it } from "vitest";

// Import the module under test — will fail until src/utils/redactor.ts is created
import { redactor } from "./redactor";

describe("Redactor — Layer 1: static regex scrubbing", () => {
  it("Test 1: redacts sk-ant-* bearer token from string", () => {
    const input = "Bearer sk-ant-1234567890abcdefghij";
    const result = redactor.redact(input);
    expect(result).not.toContain("sk-ant-1234567890abcdefghij");
    expect(result).toContain("***REDACTED***");
  });

  it("Test 2: redacts JWT triple-segment shape from Authorization header", () => {
    const input = "Authorization: Bearer eyJabc.def.ghi";
    const result = redactor.redact(input);
    expect(result).not.toContain("eyJabc.def.ghi");
  });

  it("Test 3: redacts ANTHROPIC_API_KEY env var pattern", () => {
    const input = "ANTHROPIC_API_KEY=sk-ant-real-key-here-1234567890";
    const result = redactor.redact(input);
    expect(result).toContain("***REDACTED***");
    // Value should be gone; variable name may remain
    expect(result).not.toContain("sk-ant-real-key-here-1234567890");
  });
});

describe("Redactor — Layer 2: enrolled live values", () => {
  afterEach(() => {
    // Clear enrolled secrets between tests by creating a fresh state
    // The redactor is a singleton — we test idempotency elsewhere
  });

  it("Test 4: redacts enrolled live secret value", () => {
    redactor.enrollSecret("sk-customformat-abcdefghij");
    const result = redactor.redact("...sk-customformat-abcdefghij...");
    expect(result).not.toContain("sk-customformat-abcdefghij");
  });

  it("Test 5: does NOT redact short enrolled values (< 8 chars)", () => {
    redactor.enrollSecret("ab");
    const result = redactor.redact("absolute");
    // Short secret 'ab' must NOT cause 'absolute' to be redacted
    expect(result).toBe("absolute");
    expect(result).toContain("absolute");
  });
});

describe("Redactor — error redaction", () => {
  it("Test 6: redactError removes secrets from Error message and stack", () => {
    const err = new Error("Failed with key sk-ant-shouldredact1234567890");
    const result = redactor.redactError(err);
    expect(result).not.toContain("sk-ant-shouldredact1234567890");
  });
});

describe("Redactor — global patches", () => {
  it("Test 7: installGlobalPatches patches console.log to redact secrets", () => {
    const captured: string[] = [];

    // Intercept the original console.log BEFORE installGlobalPatches wraps it
    // so we capture what the PATCHED version actually forwards.
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      captured.push(args.map(String).join(" "));
    };

    // Now install global patches — they will wrap the spy above
    redactor.installGlobalPatches();

    // Call through the patched console.log
    console.log("test sk-ant-1234567890abcdefghij");

    // Restore
    redactor.uninstallGlobalPatches();
    console.log = originalLog;

    // The captured string should have been redacted by the patch
    const output = captured.join(" ");
    expect(output).not.toContain("sk-ant-1234567890abcdefghij");
    expect(output).toContain("***REDACTED***");
  });
});

describe("Redactor — idempotency", () => {
  it("Test 8: enrolling the same secret twice produces identical redacted output", () => {
    const secret = "sk-ant-idempotent-test-abcdefghijklm";
    redactor.enrollSecret(secret);
    redactor.enrollSecret(secret); // enroll same value again

    const result1 = redactor.redact(`key is ${secret}`);
    // Enroll again for safety
    redactor.enrollSecret(secret);
    const result2 = redactor.redact(`key is ${secret}`);

    expect(result1).toBe(result2);
    expect(result1).not.toContain(secret);
  });
});

describe("Redactor — bare Bearer token", () => {
  it("redacts `Bearer <token>` that is not part of an Authorization header", () => {
    const fake = "fixtureTOKEN0123456789abcdef";
    const out = redactor.redact(`request failed: 401 for Bearer ${fake} (retry)`);
    expect(out).not.toContain(fake);
    expect(out).toContain("Bearer ***REDACTED***");
  });

  it("keeps ordinary prose and is idempotent on redacted output", () => {
    expect(redactor.redact("uses Bearer authentication")).toBe("uses Bearer authentication");
    const once = redactor.redact("x Bearer fixtureTOKEN0123456789abcdef");
    expect(redactor.redact(once)).toBe(once);
  });
});
