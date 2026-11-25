import { useState } from 'react'
import { Alert, Button, Card, Form, Input, Typography } from 'antd'
import { LockOutlined } from '@ant-design/icons'
import { login, AdminApiError } from '../api'

const { Title, Text } = Typography

/** 未配置管理员密码 / 被锁定时的中文指引。 */
function loginHint(code) {
  if (code === 'E_ADMIN_NOT_CONFIGURED') {
    return '还没有配置管理员密码：在插件配置的 biz.adminPasswordHash 填入 scrypt 哈希后重启。'
  }
  if (code === 'E_ADMIN_LOCKED') {
    return '尝试过于频繁，请稍后再试。'
  }
  return ''
}

export default function LoginView({ onSuccess }) {
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(null)

  const submit = async (values) => {
    setSubmitting(true)
    setError(null)
    try {
      await login(values.password ?? '')
      onSuccess()
    } catch (cause) {
      const code = cause instanceof AdminApiError ? cause.code : 'UNKNOWN'
      setError({ code, text: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      style={{
        minHeight: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <Card style={{ width: 400 }} variant="outlined">
        <Title level={4} style={{ marginTop: 0, marginBottom: 4 }}>
          业务桥接 · 管理台
        </Title>
        <Text type="secondary" style={{ fontSize: 12 }}>
          仅限本机或内网访问。会话保存在 HttpOnly cookie 中。
        </Text>
        <Form layout="vertical" onFinish={submit} style={{ marginTop: 20 }} requiredMark={false}>
          <Form.Item
            label="管理员密码"
            name="password"
            rules={[{ required: true, message: '请输入管理员密码' }]}
          >
            <Input.Password prefix={<LockOutlined />} placeholder="请输入管理员密码" autoFocus />
          </Form.Item>
          {error !== null && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 16 }}
              title={error.text}
              description={loginHint(error.code) || undefined}
            />
          )}
          <Button type="primary" htmlType="submit" block loading={submitting}>
            登录
          </Button>
        </Form>
      </Card>
    </div>
  )
}
