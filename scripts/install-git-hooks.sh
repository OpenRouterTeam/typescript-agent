#!/bin/sh
# Install each hook in HOOK_DIR (relative to the repository root) as a shim in the repository's own
# .git/hooks. Never set core.hooksPath: a repo-local value skips a machine-wide hooks path (core.hooksPath
# in global or system config), whose hooks run their own checks and then chain to .git/hooks.
set -eu

if [ "${CI:-}" = "true" ] || ! git rev-parse --git-dir >/dev/null 2>&1; then
    exit 0
fi

hook_dir=$1
root=$(git rev-parse --show-toplevel)
# prepare runs from the package directory; skip when that is not where git finds the hooks, as when a
# source archive is installed inside another checkout.
here=$(CDPATH="" cd -- "$(basename "$hook_dir")" 2>/dev/null && pwd -P) || exit 0
[ "$(CDPATH="" cd -- "$root/$hook_dir" 2>/dev/null && pwd -P)" = "$here" ] || exit 0
hooks=$(git rev-parse --path-format=absolute --git-common-dir)/hooks
marker="installed by scripts/install-git-hooks.sh"

# Remove a repo-local hooks path left by an earlier setup; preserve any other custom value.
case "$(git config --local --get core.hooksPath || true)" in
    "$hook_dir" | "$hook_dir/" | "$hook_dir/_" | .husky | .husky/_)
        git config --local --unset core.hooksPath
        ;;
esac

mkdir -p "$hooks"
for source in "$root/$hook_dir"/*; do
    [ -f "$source" ] || continue
    name=$(basename "$source")
    target="$hooks/$name"
    if [ -e "$target" ] && ! grep -q "$marker" "$target"; then
        echo "Kept your existing $target; call $hook_dir/$name from it to run this repository's hook."
        continue
    fi
    cat >"$target" <<SHIM
#!/bin/sh
# $marker
hook="\$(git rev-parse --show-toplevel)/$hook_dir/$name"
[ -f "\$hook" ] || exit 0
# Same environment as Husky's runner: optional init script, HUSKY=0 to skip, and local binaries on PATH.
init="\${XDG_CONFIG_HOME:-\$HOME/.config}/husky/init.sh"
[ -f "\$init" ] && . "\$init"
[ "\${HUSKY-}" = "0" ] && exit 0
export PATH="node_modules/.bin:\$PATH"
exec sh -e "\$hook" "\$@"
SHIM
    chmod +x "$target"
done
