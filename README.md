# KubeUI

**English** · [简体中文](./README.zh-CN.md)

KubeUI is a read-only desktop app for browsing Kubernetes pods, nodes, and namespaces. Inspect pod conditions, recent events, containers, and CPU and memory usage, or select a pod to follow its container logs below the resource list. KubeUI uses Electron and your local `kubectl`. You don't need to deploy anything to the cluster.

![KubeUI showing the demo Pods list with container logs open](docs/screenshot-en.png)

## Install or update

With **Go 1.23 or later**, run this command from any directory to install or update KubeUI from [GitHub](https://github.com/WRAllen/kubeui). No clone is required.

```sh
go install github.com/WRAllen/kubeui@latest
```

```sh
kubeui --demo    # Explore sample data without connecting to a cluster
kubeui           # Use your current local configuration
kubeui --version # Print the version
```

If your shell can't find `kubeui`, add the directory printed by `go env GOBIN` to your `PATH`. If the output is empty, use the `bin` subdirectory of `go env GOPATH` (usually `$HOME/go/bin`).

To connect to a cluster, put `kubectl` on your `PATH` and configure your credentials. Install Kubie if you want to use the **kubie ctx** option in the cluster picker.

**Switch to English** using the globe menu at the bottom of the sidebar. The first launch defaults to Simplified Chinese (简体中文). Switching languages keeps your cluster, filters, and log stream in place. KubeUI remembers the language on this device. Resource names, label values, and log messages stay in their original language.

### Runtime and offline use

The Go executable embeds the app code and UI. You can install and run KubeUI without Node.js or npm. Electron reads the entry point and version from `package.json`.

The first time you open a window, KubeUI downloads [Electron 45.8.2](https://github.com/electron/electron/releases/tag/v45.8.2) for your platform, verifies its SHA-256 checksum, and extracts it under `kubeui` in your user cache directory. This may take a few minutes. Subsequent launches reuse the cached runtime, so the demo works offline.

If downloads are restricted, obtain the official ZIP for your platform and set `KUBEUI_ELECTRON_ZIP` to its absolute path. This example uses the archive for an Apple Silicon Mac.

```sh
KUBEUI_ELECTRON_ZIP="$HOME/Downloads/electron-v45.8.2-darwin-arm64.zip" kubeui --demo
```

KubeUI targets macOS, Linux, and Windows on x64 and arm64. The desktop UI has been tested on an Apple Silicon Mac. Linux requires a graphical desktop and Electron's system libraries. On platforms where Kubie is unavailable, use the kubeconfig picker.

## Uninstall

Quit KubeUI and run the commands below with the same Go settings you used to install it. They remove only the KubeUI executable. The cached Electron runtime, app preferences, and Kubernetes configuration stay on your device.

**macOS / Linux**

```sh
go_bin="$(go env GOBIN)" && go_path="$(go env GOPATH)" &&
  [ -n "${go_bin:-${go_path%%:*}}" ] &&
  rm "${go_bin:-${go_path%%:*}/bin}/kubeui"
```

**Windows PowerShell**

```powershell
$goBin = go env GOBIN
if (-not $goBin) {
    $goPath = ((go env GOPATH) -split ';')[0]
    $goBin = Join-Path $goPath 'bin'
}
Remove-Item -LiteralPath (Join-Path $goBin 'kubeui.exe')
```

## Find and filter resources

Searches match any part of a string, ignore case, and update as you type, paste, or delete text. This applies to pods, nodes, namespaces, the cluster picker, and logs. For example, `GaTe` matches `api-gateway`. Clear the search box to see the full list within the current scope.

Scroll continuously or drag the scrollbar to the end of a resource list. Search, filters, and sorting apply to **all results** in the current scope. KubeUI renders only the visible rows and a small buffer above and below them. Scrolling makes no extra cluster requests.

To hide canary pods, enter `canary` in **Exclude (不包含)** on the Pods tab. Enter `canary, test` to hide pods whose **names** contain either term. Separate terms with spaces, commas, or Chinese commas (`，`). Exclusions apply immediately, ignore case, and work alongside search and status filters. They stay in effect when you refresh, change namespaces, or open a node's pods. Clear the field to remove them. Switching clusters or restarting the app also clears the field.

## Inspect pods and containers

Click a count in the **Ready (就绪)** column, such as `0/1`, `1/1`, or `1/2`, to open **Containers (容器列表)**. Each row shows the container's status, readiness, restart count, CPU, and memory. A container can be `Running` and still show **Not ready (未就绪)**. Click its name for details, use **‹ Back to containers (‹ 返回容器列表)** to return, or click **Logs (日志)** to follow that container's output.

Click a pod name or its status to open its details. The dialog shows Pod conditions and a list of containers. Select a container to inspect its image, state records, resource requests and limits, and current CPU and memory usage. Click **Logs (日志)** there to open that container's logs directly. Select **‹ Back to Pod (‹ 返回 Pod)** to return to the container list. The **Events (事件)** button before **Logs (日志)** on each Pod row opens that pod's recent events directly; events are requested on demand and can be empty after the cluster's retention window. The Ready column turns red when an active pod is not fully ready; completed pods are not marked. Pod names are sized to fit in full; hover over any truncated value in another column to see its complete text. Drag the right edge of any table header to resize that column; double-click the edge to restore automatic sizing. Manual widths last for the current session.

When metrics-server is installed and your account can read metrics, the Pods list has sortable **CPU** and **Memory (内存)** columns, and pod and node details show current usage. Container details show usage alongside requests and limits. KubeUI scales large memory values from `kubectl top` to Gi or Ti. In the pod and container lists, hover over memory usage to see the exact value. Pod, container, and node details show it in parentheses, for example `1.24Ti (1300767Mi)`. Without metrics-server or permission, these fields show `—` and the rest of KubeUI keeps working.

## View container logs

1. Check the cluster name in the upper left. Open the picker to search for a context, switch contexts, or open a trusted local kubeconfig file.
2. Select **Pods** and choose a namespace. Search by name, IP address, node, or label, or select **Issues only (仅异常)** in the status filter.
3. Click **Logs (日志)** on a pod. Check the namespace and pod name above the log panel, then choose a container and how many recent lines to load. **Previous (上次运行)** shows logs from before a restart if the node still has them.
4. Scroll up to pause the view. Click **Resume (继续)** to jump to the latest entry. Drag the divider to resize the panel. Double-click the divider or use the expand button to maximize the panel. Repeat to restore the split view.
5. Click the moon icon **Dark (深色)** to switch the log background between light and dark. KubeUI saves this preference locally.
6. Enable **Wrap lines (自动换行)** for long entries. If the application already prints timestamps, click **Timestamps (时间戳)** to hide the Kubernetes time column. These display options leave the log stream running.
7. Type in the log search box to filter entries. The copy button in the header copies the filtered entries with Kubernetes timestamps and the original line breaks, regardless of display settings. Close the panel to stop the stream.

Click a namespace name to inspect its details. Switching clusters clears the previous data and closes the log panel.

## Browse pods on a node

Select **Nodes (节点)**. Click a node name, its row, or **View Pods (查看 Pods)** to list pods across all namespaces on that node. The node name appears at the top. Searching, filtering by namespace, and refreshing keep the list scoped to that node. Click **Logs (日志)** to open a container's logs.

Click **‹ Nodes (‹ 节点)** to return to the node list with your search, status filter, sort order, and scroll position intact. To inspect a node's IP address, operating system, kernel, container runtime, capacity, allocatable resources, conditions, taints, current CPU and memory usage, and labels, click **Details (详情)** in its Actions column.

## Use Kubie

### Switch contexts in the app

Open the cluster picker in the upper left, select **kubie ctx**, search for a context, and select it. This integration has been tested with Kubie 0.28.0. Without Kubie, use **Current configuration (当前配置)** or open a trusted local kubeconfig. Demo mode only shows fictional contexts.

- **Check the target.** The picker shows the context. Below it are the cluster, user alias, API endpoint, KubeUI version, and Kubernetes server version. The API field omits paths and credentials. Hover to see the scheme, or click the information area to expand long values.
- **Check the connection.** KubeUI lists contexts with `kubie ctx` and runs `kubie ctx <name>` in a private temporary session. Duplicate names are disabled. KubeUI stops the old log stream, checks the context name, cluster, and user alias, then checks the configuration again after fetching the selected resources. A green dot means the list loaded successfully. If authentication, connection, or permission checks fail, KubeUI clears the old data and displays the error. Always verify the endpoint if the configuration itself might point to the wrong cluster.
- **Session isolation.** Switching in the app leaves your terminal session and global kubeconfig unchanged. KubeUI cleans up its temporary session when you switch or quit normally. Kubie tracks the last context used. Even listing contexts can update that record when only one context is available.
- **Return to the startup configuration.** Choose **Current configuration (当前配置) → Restore startup configuration (恢复启动配置)**.

### Start from a Kubie shell

Run `kubie ctx` in a terminal. After selecting a context, run `kubeui` inside the shell that Kubie opens.

```sh
kubie ctx
kubeui
```

KubeUI inherits `KUBECONFIG` from the launching process and uses the current context's namespace, falling back to `default`. Kubie often creates a temporary configuration containing just one context, so the picker may show only one cluster.

To keep the shell available, start KubeUI with `make run &` from source or `kubeui &` after installation. KubeUI watches the active configuration file. If `kubie ctx` or `kubie ns` changes that file in the same session, KubeUI stops pending queries and reloads the configuration. Keep the original shell open. A Kubie session in another terminal is independent. If you choose a different configuration in the app, restore the startup configuration to follow the original shell again.

## Read-only access and log limits

- KubeUI only runs `kubectl config view`, `kubectl get` (including the server version query), `kubectl top`, and `kubectl logs` for cluster access. The UI has no delete, edit, restart, or container shell actions. Your account retains its existing permissions in other tools.
- Use read-only credentials with the minimum required permissions. Listing resources requires `list` in the selected scope. Viewing logs usually requires `get` on `pods` and `pods/log`. Pod details load recent events, which usually requires `list` on `events`. Usage fields require metrics-server and read access to pods and nodes in `metrics.k8s.io`. If you lack cluster-wide access, choose a namespace you can read.
- Only open trusted kubeconfig files. Depending on the configuration, kubectl may run a local authentication plugin. Logs, event messages, and container state messages may contain sensitive information. Check them before copying.
- KubeUI keeps logs in memory. It starts with the most recent 500 lines by default, limits each line to 16 KiB, and buffers up to 256 KiB of unread data. The UI fetches batches about every 120 ms and retains up to 5,000 lines or roughly 2 million UTF-16 code units, whichever comes first. Only rows near the viewport are rendered. Pausing freezes the view while the background process keeps receiving logs. KubeUI warns when it skips or truncates data. For complete history, use your cluster's log storage.

## Development and testing

From the source directory, use `make run` or `make demo` to try local changes. Both use `go run`, so you can test changes without reinstalling.

```sh
make test    # Run Go tests and, when Node.js is available, JS and local API tests
make smoke   # Exercise the demo UI in Electron
```

The JavaScript tests use Node.js 22.12 or later and require no third-party packages. The integration tests use temporary configurations and a local loopback server. They report a skip if kubectl is missing or the system blocks local listeners.
