import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";

const workflow = readFileSync(new URL("../../.github/workflows/deploy-staging-preview.yml", import.meta.url), "utf8");
const uploadStep = Preconditions.checkExists(
  workflow.split("      - name: Upload API preview secrets\n")[1]?.split("\n      - name:")[0],
  "preview secret upload step",
);
const script = Preconditions.checkExists(uploadStep.split("        run: |\n")[1], "preview secret upload script")
  .split("\n")
  .map((line) => line.replace(/^ {10}/, ""))
  .join("\n");
const secrets = {
  DISCORD_TOKEN: "discord",
  XBOX_PASSWORD: "xbox",
  MICROSOFT_CLIENT_SECRET: "microsoft",
  SESSION_SECRET: "session",
  TOKEN_ENCRYPTION_SECRET: "encryption",
};

function runSecretUpload(sessionSecret: string): void {
  const explicitBash = /^ {8}shell: bash$/m.test(uploadStep);
  const shellOptions = explicitBash ? ["--noprofile", "--norc", "-eo", "pipefail"] : ["-e"];
  execFileSync("bash", [...shellOptions, "-c", `npx() { cat >/dev/null; }\n${script}`], {
    env: { ...process.env, ...secrets, SESSION_SECRET: sessionSecret },
    stdio: "pipe",
  });
}

describe("staging preview secret upload", () => {
  it("fails when a required secret is missing even if Wrangler succeeds", () => {
    expect(() => {
      runSecretUpload("");
    }).toThrow();
  });

  it("accepts all required secrets", () => {
    expect(() => {
      runSecretUpload("session");
    }).not.toThrow();
  });
});
