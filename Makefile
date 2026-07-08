.PHONY: help test validate build run clean

help: ## Show this help message
	@echo "Local Business Prospector targets:"
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

test: ## Run tests
	@npm test

validate: ## Validate application and run tests
	@npm run validate

build: ## Syntax-check application files
	@npm run build

run: ## Run local web UI
	@mkdir -p out
	npm run web

clean: ## Clean generated output and temporary files
	@npm run clean
