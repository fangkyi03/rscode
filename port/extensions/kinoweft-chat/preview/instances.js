// Executed by macOS JavaScript for Automation. Scope quit requests to this checkout's previews.
ObjC.import('AppKit')
function run([executable, root, legacy, reuse]) {
  const shell = Application.currentApplication()
  shell.includeStandardAdditions = true
  const prefix = executable + ' --force-disable-user-env --user-data-dir '
  function previews() {
    const rows = shell.doShellScript('/bin/ps -ww -U "$(/usr/bin/id -u)" -o pid=,command=')
    const result = []
    for (const line of rows.split(/[\r\n]+/)) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line)
      if (!match) continue
      const command = match[2]
      if (command !== executable && !command.startsWith(executable + ' ')) continue
      const args = command.startsWith(prefix) ? command.slice(prefix.length) : ''
      const version = args.startsWith(root + '/') && /^([a-f0-9]{16})(?: |$)/.exec(args.slice(root.length + 1))
      if (!version && args !== legacy && !args.startsWith(legacy + ' '))
        throw Error('该应用正在使用其他配置，已保留原窗口并停止启动。')
      result.push({
        pid: Number(match[1]),
        version: version ? version[1] : '',
      })
    }
    return result
  }
  function application(pid) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)
    if (app.isNil() || ObjC.unwrap(app.executableURL.path) !== executable)
      throw Error('无法核实预览实例，已停止启动。')
    return app
  }
  const running = previews()
  const keep = reuse && running.find((item) => item.version === reuse)
  for (const item of running) {
    if (item === keep) continue
    if (!application(item.pid).terminate) throw Error('旧预览未接受退出请求，已停止启动。')
  }
  // A successful quit request only means it was delivered. Wait for actual exit, including save dialogs.
  for (let attempt = 0; attempt <= 100; attempt++) {
    const remaining = previews()
    if (!remaining.length) return 'start'
    if (keep && remaining.length === 1 && remaining[0].pid === keep.pid && remaining[0].version === reuse) {
      application(keep.pid).activateWithOptions($.NSApplicationActivateIgnoringOtherApps)
      return 'reuse'
    }
    if (attempt < 100) delay(0.25)
  }
  throw Error('旧预览仍在运行，请处理未保存的编辑或退出提示后重试。未启动新实例。')
}
