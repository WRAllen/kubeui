.PHONY: run demo test smoke install

run:
	go run .

demo:
	go run . --demo

install:
	go install .

smoke:
	go run . --demo --smoke

test:
	go test ./...
	@if command -v node >/dev/null 2>&1; then node --test test/*.test.cjs; else echo "未安装 Node.js，跳过 JS 测试。"; fi
