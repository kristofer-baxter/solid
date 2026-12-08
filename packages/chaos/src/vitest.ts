import { expect } from "vitest";
import type { DiagnosticCode } from "@solidjs/signals";
import type { ChaosCode, ChaosReport } from "./types.js";

export class ChaosAssertionError extends Error {
  readonly report: ChaosReport;

  constructor(message: string, report: ChaosReport) {
    super(message);
    this.name = "ChaosAssertionError";
    this.report = report;
  }
}

export function expectNoChaosFindings(report: ChaosReport): void {
  if (!report.ok) {
    throw new ChaosAssertionError(report.summary, report);
  }
}

export function expectChaosFinding(report: ChaosReport, code: ChaosCode | DiagnosticCode): void {
  const matched = report.findings.some(f => f.code === code);
  if (!matched) {
    const found =
      report.findings.length === 0 ? "none" : report.findings.map(f => f.code).join(", ");
    throw new ChaosAssertionError(
      `Expected @solidjs/chaos finding "${code}", but found: ${found}.\n${report.summary}`,
      report
    );
  }
}

interface MatcherResult {
  pass: boolean;
  message: () => string;
}

function runAssertion(check: () => void, negatedMessage: string): MatcherResult {
  try {
    check();
    return { pass: true, message: () => negatedMessage };
  } catch (error) {
    if (error instanceof ChaosAssertionError) {
      return { pass: false, message: () => error.message };
    }
    throw error;
  }
}

expect.extend({
  toHaveNoChaosFindings(report: ChaosReport) {
    return runAssertion(
      () => expectNoChaosFindings(report),
      "Expected @solidjs/chaos findings, but the report was clean."
    );
  },
  toHaveChaosFinding(report: ChaosReport, code: ChaosCode | DiagnosticCode) {
    return runAssertion(
      () => expectChaosFinding(report, code),
      `Expected @solidjs/chaos finding "${code}" not to occur, but it did.`
    );
  }
});

interface ChaosMatchers<R = unknown> {
  toHaveNoChaosFindings(): R;
  toHaveChaosFinding(code: ChaosCode | DiagnosticCode): R;
}

declare module "vitest" {
  interface Matchers<T = any> extends ChaosMatchers<T> {}
}
