EXT_DIR  := extension
# Top-level keys only: relies on npm's two-space package.json formatting
# (tests/makefile.test.mjs pins it), so no node is needed to name the .vsix.
EXT_NAME := $(shell sed -n 's/^  "name": *"\([^"]*\)".*/\1/p' $(EXT_DIR)/package.json)
EXT_VER  := $(shell sed -n 's/^  "version": *"\([^"]*\)".*/\1/p' $(EXT_DIR)/package.json)
ifeq ($(and $(EXT_NAME),$(EXT_VER)),)
$(error could not read top-level "name"/"version" from $(EXT_DIR)/package.json; expects npm's two-space formatting)
endif
VSIX     := $(EXT_DIR)/$(EXT_NAME)-$(EXT_VER).vsix
DEPS     := $(EXT_DIR)/node_modules/.package-lock.json
HAVE_NODE := $(shell command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 && echo yes)

.PHONY: all test package install clean

all: test package

test:
	npm test

$(DEPS): $(EXT_DIR)/package.json $(EXT_DIR)/package-lock.json
	cd $(EXT_DIR) && npm ci

package: $(DEPS)
	cd $(EXT_DIR) && npm run package

ifeq ($(HAVE_NODE),yes)
install: package
endif
install:
	@command -v code >/dev/null 2>&1 || { echo "make install: 'code' CLI not found on PATH; install $(VSIX) via Extensions > Install from VSIX..., or in VS Code run 'Shell Command: Install 'code' command in PATH'" >&2; exit 1; }
	@test -f $(VSIX) || { echo "make install: $(VSIX) not found and node/npm are not on PATH; run 'make package' where node is available (e.g. the dev container)" >&2; exit 1; }
	code --install-extension $(VSIX)

clean:
	rm -f $(EXT_DIR)/$(EXT_NAME)-*.vsix
