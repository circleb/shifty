// Workers Builds calls `npx wrangler deploy`. Wrangler validates the Worker name
// with one API request and treats a rate limit (error 971) as fatal. Retry it
// after Retry-After so CI does not fail on a transient Cloudflare throttle.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const target = join(dirname(fileURLToPath(import.meta.url)), "../node_modules/wrangler/wrangler-dist/cli.js");
const source = readFileSync(target, "utf8");

const marker = "async function fetchWorkerForNameCheck(";
if (source.includes(marker)) {
  process.exit(0);
}

const needle = `	const worker = await fetchResult$3(complianceConfig, \`/accounts/\${accountId}/workers/workers/\${workerName}\`).catch((e) => {
		logger$5.debug(e);
		if (isWorkerNotFoundError(e)) return;
		if (e instanceof APIError) throw new FatalError("An error occurred while trying to validate that the Worker name matches what is expected by the build system.\\n" + e.message + "\\n" + e.notes.map((note) => note.text).join("\\n"), { telemetryMessage: "ci match tag validation api error" });
		throw new FatalError("The Worker name could not be validated against what is expected by the build system. Please retry the build. If the problem persists, please contact support.", { telemetryMessage: "ci match tag validation failed" });
	});`;

const helper = `async function fetchWorkerForNameCheck(complianceConfig, accountId, workerName) {
	const resource = \`/accounts/\${accountId}/workers/workers/\${workerName}\`;
	for (let attempt = 1; ; attempt++) {
		try {
			return await fetchResult$3(complianceConfig, resource);
		} catch (err) {
			const waitMs = err?.retryAfterMs;
			const rateLimited = err?.code === 971 || err?.status === 429;
			if (!rateLimited || attempt >= 5 || typeof waitMs !== "number" || waitMs > 120000) throw err;
			logger$5.log(\`Cloudflare rate limited the Worker name check. Waiting \${Math.ceil(waitMs / 1000)}s, then retrying...\`);
			await new Promise((resolve) => setTimeout(resolve, waitMs));
		}
	}
}
`;

const replacement = `	const worker = await fetchWorkerForNameCheck(complianceConfig, accountId, workerName).catch((e) => {
		logger$5.debug(e);
		if (isWorkerNotFoundError(e)) return;
		if (e instanceof APIError) throw new FatalError("An error occurred while trying to validate that the Worker name matches what is expected by the build system.\\n" + e.message + "\\n" + e.notes.map((note) => note.text).join("\\n"), { telemetryMessage: "ci match tag validation api error" });
		throw new FatalError("The Worker name could not be validated against what is expected by the build system. Please retry the build. If the problem persists, please contact support.", { telemetryMessage: "ci match tag validation failed" });
	});`;

if (!source.includes(needle)) {
  console.error("Wrangler name-check patch could not find its target. The installed wrangler build does not match the expected layout.");
  process.exit(1);
}

const anchor = "async function verifyWorkerMatchesCITag(";
const anchorAt = source.indexOf(anchor);
if (anchorAt < 0) {
  console.error("Wrangler name-check patch could not find verifyWorkerMatchesCITag().");
  process.exit(1);
}

const next = source.slice(0, anchorAt) + helper + source.slice(anchorAt).replace(needle, replacement);
if (!next.includes(marker) || !next.includes("fetchWorkerForNameCheck(complianceConfig, accountId, workerName)")) {
  console.error("Wrangler name-check patch did not apply cleanly.");
  process.exit(1);
}

writeFileSync(target, next);
console.log("Patched Wrangler to retry the Worker name check when Cloudflare rate limits it.");
