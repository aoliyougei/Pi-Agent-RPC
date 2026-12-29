#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
node --input-type=commonjs - <<'NODE'
const assert = require('node:assert/strict');
const {pi, project} = require('./SOURCE_MANIFEST.json');
assert.equal(project.version, '0.6.0');
assert.equal(pi.version, '1.11.0');
assert.equal(pi.revision, '968e93846beaa5c881d32ed95dd8b7be072e323f');
assert.equal(pi.path, 'source/upstream/pi');
assert.equal(require('./source/upstream/pi/packages/coding-agent/package.json').version, pi.version);
assert.equal(pi.officialTree, '2436071d2746f40b238fc5bf1f9e4294f05dfc92');
assert.equal(pi.adaptedTree, 'af948589cfb6fe7a903bf48483636a209cd56c98');
NODE
# Index a clean snapshot in a disposable repository. Reconstruct only the original
# tree identity from public blob IDs, never the removed client credentials.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY
git init -q "$tmp"
export GIT_DIR="$tmp/.git"
index_tree() {
  export GIT_WORK_TREE="$1"
  git read-tree --empty
  (cd "$1" && git -c core.filemode=true add -f -- .)
}
original=2436071d2746f40b238fc5bf1f9e4294f05dfc92
if [ "$#" -gt 0 ]; then
  index_tree "$(cd "$1" && pwd)"
  test "$(git write-tree)" = "$original"
fi
index_tree "$ROOT/source/upstream/pi"
test "$(git write-tree)" = af948589cfb6fe7a903bf48483636a209cd56c98
core=packages/coding-agent/src/core
git update-index --add --cacheinfo "100644,13ea4d6f8b2fee53e98f212d11d67b29afba9879,$core/client-identity.ts"
git update-index --add --cacheinfo "100644,e8d94515e1492394b05e2748de82bc6c2b7e4fa9,$core/model-runtime.ts"
test "$(git write-tree --missing-ok)" = "$original"
printf '%s\n' 'Pi upstream verification passed: only the two approved OAuth files differ'
