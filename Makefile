MODULES_DIR ?= $(HOME)/.local/share/FoundryVTT/Data/modules
INSTALL_PATH := $(MODULES_DIR)/dev-bridge

.PHONY: install test

install:
	rm -rf "$(INSTALL_PATH)"
	mkdir -p "$(INSTALL_PATH)"
	cp module.json dev-bridge.mjs "$(INSTALL_PATH)/"
	@echo "Installed Dev Bridge to $(INSTALL_PATH). Enable it once in the world's Manage Modules screen."

test:
	npm test
