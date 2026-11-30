/**
 * 设备报修申请单 · 页面钩子（form-mate 能力）
 *
 * 页面只做三件事，其余（触发、组包、SSE、异常兜底）交给 SDK：
 *   getBizId   每次提交前现取一个业务单据 id
 *   getContext 发送前抓当前表单快照（含空的选填字段与选项，模型才能映射）
 *   applyResult 收尾后把【数据】段的 fields 回填到表单
 *
 * 表单结构由 fields.json 生成：每个字段一个 [data-field="<name>"] 容器。
 */
;(function () {
  'use strict'

  /** 从模型正文里取【数据】段的 JSON（容忍前后空白/多余标点）。 */
  function extractJson(text) {
    if (typeof text !== 'string') return null
    var marker = text.lastIndexOf('【数据】')
    var slice = marker >= 0 ? text.slice(marker + '【数据】'.length) : text
    var start = slice.indexOf('{')
    var end = slice.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      return JSON.parse(slice.slice(start, end + 1))
    } catch (error) {
      return null
    }
  }

  function containers() {
    return Array.prototype.slice.call(document.querySelectorAll('[data-field]'))
  }

  function containerOf(name) {
    var list = containers()
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].getAttribute('data-field') === String(name)) return list[i]
    }
    return null
  }

  /** 取一个字段当前值（统一成字符串；多选按逗号拼接）。 */
  function readValue(box) {
    var control = box.querySelector('input, select, textarea')
    if (!control) return ''
    if (control.type === 'radio') {
      var checked = box.querySelector('input[type="radio"]:checked')
      return checked ? checked.value : ''
    }
    if (control.type === 'checkbox') {
      var picked = Array.prototype.slice
        .call(box.querySelectorAll('input[type="checkbox"]:checked'))
        .map(function (node) { return node.value })
      return picked.join(',')
    }
    if (control.tagName === 'SELECT') return control.value
    return (control.value || '').trim()
  }

  /** 把一个值写回字段；select 先比 value 再比显示文案，radio 按值匹配。 */
  function writeValue(box, raw) {
    if (raw === undefined || raw === null) return false
    var control = box.querySelector('input, select, textarea')
    if (!control) return false
    var text = String(raw).trim()
    if (text === '') return false

    if (control.type === 'radio') {
      var radios = Array.prototype.slice.call(box.querySelectorAll('input[type="radio"]'))
      var hit = radios.find(function (node) { return node.value === text })
      if (!hit) return false
      hit.checked = true
      return true
    }
    if (control.type === 'checkbox') {
      var values = text.split(/[,，、;；\s]+/).filter(Boolean)
      var changed = false
      Array.prototype.slice.call(box.querySelectorAll('input[type="checkbox"]')).forEach(function (node) {
        var on = values.indexOf(node.value) >= 0
        if (on !== node.checked) { node.checked = on; changed = true }
      })
      return changed
    }
    if (control.tagName === 'SELECT') {
      var match = Array.prototype.slice.call(control.options).find(function (option) {
        return option.value === text || option.textContent.trim() === text
      })
      if (!match) return false
      control.value = match.value
      return true
    }
    if (control.type === 'datetime-local') {
      var normalized = text.replace(' ', 'T').slice(0, 16)
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized)) return false
      control.value = normalized
      return true
    }
    control.value = text
    return true
  }

  var hooks = {
    getBizId: function () {
      return 'DEMO-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    },

    getContext: function () {
      var at = new Date().toISOString()
      var fields = containers().map(function (box) {
        var control = box.querySelector('input, select, textarea')
        var item = {
          name: box.getAttribute('data-field'),
          label: box.getAttribute('data-label') || '',
          type: box.getAttribute('data-type') || (control ? control.type : ''),
          required: box.getAttribute('data-required') === '1',
          value: readValue(box),
        }
        var options = box.getAttribute('data-options')
        if (options) {
          try {
            item.options = JSON.parse(options)
          } catch (error) {
            /* 选项 JSON 坏了就不带，模型仍可按标签推断 */
          }
        }
        return item
      })
      return {
        formId: document.body.getAttribute('data-form-id') || 'demo-form',
        title: document.title,
        page: location.pathname,
        at: at,
        fields: fields,
      }
    },

    applyResult: function (text) {
      var parsed = extractJson(text)
      if (!parsed || typeof parsed !== 'object') return false
      var map = {}
      if (parsed.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)) {
        map = parsed.fields
      } else if (Array.isArray(parsed.fields)) {
        parsed.fields.forEach(function (item) {
          if (item && typeof item === 'object') {
            var name = item.name || item.key
            var value = item.value !== undefined ? item.value : item.proposedValue
            if (name) map[name] = value
          }
        })
      }
      var applied = 0
      Object.keys(map).forEach(function (name) {
        var box = containerOf(name)
        if (box && writeValue(box, map[name])) applied += 1
      })
      if (applied === 0) return false
      return { note: '已回填 ' + applied + ' 个字段' }
    },
  }

  window.__bbFormMateHooks = hooks
})()
