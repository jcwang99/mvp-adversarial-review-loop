const fs = require("node:fs");
const path = require("node:path");
const { sha256File } = require("./test-policy");

// Keep receipts separate from the agent's deliverables. They detect copied
// markers and edited manifests, not a writer controlling Git metadata.
function issueReceipt(gitDir, id, file) {
  const dir = path.join(gitDir, "reviewctl-runs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id), sha256File(file), { flag: "wx", mode: 0o600 });
}

function verifiedDigest(gitDir, id, file) {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) return null;
  const receipt = path.join(gitDir, "reviewctl-runs", id);
  if (!fs.lstatSync(receipt, { throwIfNoEntry: false })?.isFile()) return null;
  const digest = fs.readFileSync(receipt, "utf8");
  return sha256File(file) === digest ? digest : null;
}

module.exports = { issueReceipt, verifiedDigest };
