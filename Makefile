.PHONY: all engine extension test test-editor eval daemon test-daemon clean

all: engine extension

# Also writes plugin/dist, which is committed: plugins install without a build step.
engine:
	cd engine && npm ci && npm run typecheck && npm run build

extension: engine
	cd extension && npm ci && npm run typecheck && npm run package

test:
	cd engine && npm test
	cd extension && npm test

test-editor:
	cd extension && npm run test:editor

# REPO must be a copy you can throw away: files in it are edited.
eval:
	cd engine && npm run eval -- "$(REPO)"

# Optional: the Rust process behind the spoken conversation.
# CACTUS_LIB_DIR must point to the folder holding libcactus.dylib or libcactus.so.
check-env:
ifndef CACTUS_LIB_DIR
	$(error CACTUS_LIB_DIR is not set. Example: CACTUS_LIB_DIR=/path/to/cactus/build make daemon)
endif

daemon: check-env
	cd daemon && cargo build --release

test-daemon: daemon
	cd daemon && cargo test

clean:
	cd daemon && cargo clean
	rm -rf engine/node_modules extension/out extension/node_modules
