import { Flex, Typography } from 'antd'

const { Text } = Typography

/**
 * 分区标题：用于抽屉/弹窗内部，替代「Card 套 Card」。
 * 视觉规则：小标题加粗 + 可选说明 + 内容，分区之间由父级 24px 间距分隔，不画分隔线、不加边框。
 */
export function Section({ title, hint, extra, children }) {
  return (
    <div>
      <Flex justify="space-between" align="flex-start" gap={12} style={{ marginBottom: 12 }}>
        <Flex align="baseline" gap={8} wrap style={{ flex: 1, minWidth: 0 }}>
          <Text strong>{title}</Text>
          {hint ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {hint}
            </Text>
          ) : null}
        </Flex>
        {extra ? <div style={{ flexShrink: 0 }}>{extra}</div> : null}
      </Flex>
      {children}
    </div>
  )
}
