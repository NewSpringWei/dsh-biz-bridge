// demo 页面公共脚本：authorize 策略切换与记录展示（与能力 SDK 无关）
;(function () {
  var modeChip = document.getElementById('chip-mode')
  var logChip = document.getElementById('chip-log')
  var logPre = document.getElementById('authorize-log')
  var modeLine = document.getElementById('mode-line')

  function text(value) {
    if (value === null || value === undefined || value === '') return '—'
    return String(value)
  }

  function renderMode(mode) {
    if (modeChip) modeChip.textContent = 'authorize ' + (mode === 'deny' ? '拒绝（fail closed）' : '允许')
    if (modeLine) modeLine.textContent = '当前：' + (mode === 'deny' ? '拒绝所有请求' : '允许请求')
  }

  function renderLog(items) {
    if (logChip) logChip.textContent = 'authorize 记录 ' + items.length + ' 条'
    if (!logPre) return
    if (items.length === 0) {
      logPre.textContent = '暂无 authorize 记录'
      return
    }
    logPre.textContent = items.map(function (item) {
      var time = new Date(item.at).toLocaleTimeString()
      return time + '  ' + item.result + '  biz=' + text(item.bizId) + '  mode=' + item.mode
    }).join('\n')
  }

  function refresh() {
    fetch('/demo-api/logs?limit=8').then(function (res) { return res.json() }).then(function (data) {
      renderMode(data.mode)
      renderLog(data.items || [])
    }).catch(function () {
      if (modeChip) modeChip.textContent = 'authorize 策略不可用'
    })
  }

  var buttons = document.querySelectorAll('[data-mode]')
  for (var i = 0; i < buttons.length; i += 1) {
    buttons[i].addEventListener('click', function () {
      var mode = this.getAttribute('data-mode')
      fetch('/demo-api/mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: mode })
      }).then(function () { refresh() }).catch(function () {})
    })
  }

  refresh()
  setInterval(refresh, 5000)
})()
