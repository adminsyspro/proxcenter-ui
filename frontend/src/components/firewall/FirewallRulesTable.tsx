'use client'

import React from 'react'
import { useTranslations } from 'next-intl'
import {
  Box,
  Button,
  Chip,
  IconButton,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
  alpha,
  useTheme,
} from '@mui/material'

import type { FirewallRule, SecurityGroup } from './types'
import { ActionChip, formatService } from './shared'
import { formatLogLevel } from './logLevels'
import RuleLogsButton from './RuleLogsButton'

export type TableVariant = 'vm' | 'node'

interface FirewallRulesTableProps {
  rules: FirewallRule[]
  saving: boolean
  draggedRule: number | null
  dragOverRule: number | null
  availableGroups: SecurityGroup[]
  variant: TableVariant
  /** The rule callbacks are absent for a viewer who may not change the firewall. */
  onAddRuleOpen?: () => void
  onAddGroupOpen?: () => void
  onToggleRule?: (rule: FirewallRule) => void
  onEditRule?: (rule: FirewallRule) => void
  onDeleteRule?: (pos: number) => void
  onDragStart?: (e: React.DragEvent, pos: number) => void
  onDragEnd?: (e: React.DragEvent) => void
  onDragOver?: (e: React.DragEvent, pos: number) => void
  onDragLeave?: () => void
  onDrop?: (e: React.DragEvent, toPos: number) => void
  /** Extra buttons to render in the header next to Add Rule */
  headerExtra?: React.ReactNode
  /** Opens the firewall log narrowed to one rule (ui#1114); no icon when absent. */
  onShowRuleLogs?: (rule: FirewallRule) => void
}

export default function FirewallRulesTable({
  rules,
  saving,
  draggedRule,
  dragOverRule,
  availableGroups,
  variant,
  onAddRuleOpen,
  onAddGroupOpen,
  onToggleRule,
  onEditRule,
  onDeleteRule,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  headerExtra,
  onShowRuleLogs,
}: FirewallRulesTableProps) {
  const theme = useTheme()
  const t = useTranslations()

  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 2, flexWrap: 'wrap', gap: 1 }}>
        <Typography variant="h6" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className={variant === 'vm' ? 'ri-shield-keyhole-line' : 'ri-shield-line'} style={{ fontSize: 20 }} />
          {t('security.firewall')}
          {rules.length > 0 && (
            <Chip size="small" label={rules.length} sx={{ ml: variant === 'vm' ? 0.5 : 1, height: 20, fontSize: 11 }} />
          )}
        </Typography>
        <Box sx={{ display: 'flex', gap: variant === 'vm' ? 0.5 : 1, alignItems: 'center', flexShrink: 0 }}>
          {headerExtra}
          {onAddGroupOpen && <Button
            size="small"
            variant="outlined"
            startIcon={<i className="ri-shield-check-line" />}
            onClick={onAddGroupOpen}
            disabled={availableGroups.length === 0}
            sx={variant === 'vm' ? { fontSize: 11 } : undefined}
          >
            Security Group
          </Button>}
          {onAddRuleOpen && <Button
            size="small"
            variant="contained"
            startIcon={<i className="ri-add-line" />}
            onClick={onAddRuleOpen}
            sx={variant === 'vm' ? { fontSize: 11 } : undefined}
          >
            {t('network.addRule')}
          </Button>}
        </Box>
      </Box>

      {rules.length === 0 ? (
        <Box sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>
          <i className="ri-shield-line" style={{ fontSize: 48, opacity: 0.3 }} />
          <Typography variant="body2" sx={{ mt: 1 }}>{t('common.noData')}</Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {t('network.addSecurityGroupOrRule')}
          </Typography>
        </Box>
      ) : (
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow sx={{ bgcolor: alpha(theme.palette.background.default, 0.5) }}>
                <TableCell sx={{ fontWeight: 700, width: 30, p: 0.5 }}></TableCell>
                <TableCell sx={{ fontWeight: 700, p: 0.5, width: 35 }}>#</TableCell>
                <TableCell sx={{ fontWeight: 700, p: 0.5, width: 55 }}>Active</TableCell>
                {variant === 'vm' ? (
                  <>
                    <TableCell sx={{ fontWeight: 700, p: 0.5, width: 70 }}>{t('firewall.direction')}</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5 }}>Source</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5 }}>Dest</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5, width: 100 }}>{t('firewall.service')}</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5, width: 90 }}>{t('firewall.action')}</TableCell>
                  </>
                ) : (
                  <>
                    <TableCell sx={{ fontWeight: 700, p: 0.5, width: 70 }}>Type</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5, width: 180 }}>Action</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5 }}>Source</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5 }}>Dest</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5, width: 60 }}>Proto</TableCell>
                    <TableCell sx={{ fontWeight: 700, p: 0.5, width: 70 }}>Port</TableCell>
                  </>
                )}
                {/* Log level + Comment are shared by both variants, so they stay
                    outside the conditional above — that is what keeps the two
                    column layouts in step with the body cells. */}
                <TableCell sx={{ fontWeight: 700, p: 0.5, width: 80 }}>{t('firewall.logLevel')}</TableCell>
                <TableCell sx={{ fontWeight: 700, p: 0.5 }}>{t('network.comment')}</TableCell>
                <TableCell sx={{ width: onShowRuleLogs ? 120 : 90 }}></TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rules.map((rule) => {
                const isGroup = rule.type === 'group'
                const groupName = isGroup ? (rule.action || 'Unknown') : null
                const isDragging = draggedRule === rule.pos
                const isDragOver = dragOverRule === rule.pos

                return (
                  <TableRow
                    key={rule.pos}
                    hover
                    draggable={!!onDrop}
                    onDragStart={(e) => onDragStart?.(e, rule.pos)}
                    onDragEnd={onDragEnd}
                    onDragOver={(e) => onDragOver?.(e, rule.pos)}
                    onDragLeave={onDragLeave}
                    onDrop={(e) => onDrop?.(e, rule.pos)}
                    sx={{
                      bgcolor: isGroup ? alpha(theme.palette.primary.main, 0.03) : 'transparent',
                      cursor: onDrop ? 'grab' : 'default',
                      opacity: isDragging ? 0.5 : 1,
                      borderTop: isDragOver ? `2px solid ${theme.palette.primary.main}` : undefined,
                      transition: 'border-top 0.1s ease',
                      '&:hover': {
                        bgcolor: isGroup ? alpha(theme.palette.primary.main, 0.08) : undefined
                      },
                      '&:active': {
                        cursor: 'grabbing'
                      }
                    }}
                  >
                    {/* Drag Handle */}
                    <TableCell sx={{ p: 0.5, textAlign: 'center' }}>
                      {onDrop && <i className="ri-draggable" style={{ fontSize: 16, color: theme.palette.text.disabled }} />}
                    </TableCell>

                    {/* Position */}
                    <TableCell sx={{ color: 'text.secondary', fontSize: 11, p: 0.5 }}>
                      {rule.pos}
                    </TableCell>

                    {/* Active switch */}
                    <TableCell sx={{ p: 0.5 }}>
                      <Switch
                        size="small"
                        checked={rule.enable !== 0}
                        onChange={() => onToggleRule?.(rule)}
                        disabled={saving || !onToggleRule}
                        color="success"
                      />
                    </TableCell>

                    {variant === 'vm' ? (
                      <>
                        {/* Direction - colored chips */}
                        <TableCell sx={{ p: 0.5 }}>
                          <Chip
                            label={isGroup ? 'GROUP' : rule.type?.toUpperCase() || 'IN'}
                            size="small"
                            sx={{
                              height: 20, fontSize: 10, fontWeight: 600,
                              bgcolor: isGroup ? alpha('#8b5cf6', 0.22) : rule.type === 'in' ? alpha('#3b82f6', 0.22) : alpha('#ec4899', 0.22),
                              color: isGroup ? '#8b5cf6' : rule.type === 'in' ? '#3b82f6' : '#ec4899'
                            }}
                          />
                        </TableCell>

                        {/* Source */}
                        <TableCell sx={{ color: (isGroup || !rule.source) ? 'text.disabled' : 'text.primary', fontSize: 11, p: 0.5 }}>
                          {isGroup ? '-' : (rule.source || 'any')}
                        </TableCell>

                        {/* Dest */}
                        <TableCell sx={{ color: (isGroup || !rule.dest) ? 'text.disabled' : 'text.primary', fontSize: 11, p: 0.5 }}>
                          {isGroup ? '-' : (rule.dest || 'any')}
                        </TableCell>

                        {/* Service (proto+port merged) */}
                        <TableCell sx={{ fontSize: 11, p: 0.5 }}>
                          {formatService(rule)}
                        </TableCell>

                        {/* Action / Security Group name */}
                        <TableCell sx={{ p: 0.5 }}>
                          {isGroup ? (
                            <Chip
                              icon={<i className="ri-shield-line" style={{ fontSize: 10 }} />}
                              label={groupName}
                              size="small"
                              sx={{
                                height: 22, fontSize: 10, fontWeight: 600,
                                bgcolor: alpha('#8b5cf6', 0.22), color: '#8b5cf6',
                                '& .MuiChip-icon': { color: '#8b5cf6' }
                              }}
                            />
                          ) : (
                            <ActionChip action={rule.action || 'ACCEPT'} />
                          )}
                        </TableCell>
                      </>
                    ) : (
                      <>
                        {/* Type */}
                        <TableCell sx={{ p: 0.5 }}>
                          {isGroup ? (
                            <Chip
                              label="GROUP"
                              size="small"
                              sx={{
                                fontSize: 10,
                                height: 20,
                                bgcolor: alpha(theme.palette.primary.main, 0.1),
                                color: theme.palette.primary.main,
                                fontWeight: 600
                              }}
                            />
                          ) : (
                            <Chip
                              label={rule.type?.toUpperCase()}
                              size="small"
                              variant="outlined"
                              sx={{ fontSize: 10, height: 20 }}
                            />
                          )}
                        </TableCell>

                        {/* Action */}
                        <TableCell sx={{ p: 0.5 }}>
                          {isGroup ? (
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                              <i className="ri-shield-check-line" style={{ fontSize: 14, color: theme.palette.primary.main, flexShrink: 0 }} />
                              <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap' }}>
                                {groupName}
                              </Typography>
                            </Box>
                          ) : (
                            <ActionChip action={rule.action || 'ACCEPT'} />
                          )}
                        </TableCell>

                        {/* Source */}
                        <TableCell sx={{ color: rule.source ? 'text.primary' : 'text.disabled', fontSize: 11, p: 0.5 }}>
                          {isGroup ? '-' : (rule.source || 'any')}
                        </TableCell>

                        {/* Dest */}
                        <TableCell sx={{ color: rule.dest ? 'text.primary' : 'text.disabled', fontSize: 11, p: 0.5 }}>
                          {isGroup ? '-' : (rule.dest || 'any')}
                        </TableCell>

                        {/* Proto */}
                        <TableCell sx={{ fontSize: 11, p: 0.5 }}>
                          {isGroup ? '-' : (rule.proto || 'any')}
                        </TableCell>

                        {/* Port */}
                        <TableCell sx={{ color: rule.dport ? 'text.primary' : 'text.disabled', fontSize: 11, p: 0.5 }}>
                          {isGroup ? '-' : (rule.dport || '-')}
                        </TableCell>
                      </>
                    )}

                    {/* Log level — shared by both variants, like the Comment cell below */}
                    <TableCell sx={{ fontSize: 11, p: 0.5, width: 80, color: formatLogLevel(rule.log) === '-' ? 'text.disabled' : 'text.primary' }}>
                      {formatLogLevel(rule.log)}
                    </TableCell>

                    {/* Comment */}
                    <TableCell sx={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', p: 0.5 }}>
                      <Tooltip title={rule.comment || ''}>
                        <span style={{ fontSize: 11 }}>{rule.comment || '-'}</span>
                      </Tooltip>
                    </TableCell>

                    {/* Actions */}
                    <TableCell sx={{ p: 0.5 }}>
                      <Box sx={{ display: 'flex', gap: 0 }}>
                        {onShowRuleLogs && <RuleLogsButton rule={rule} onClick={() => onShowRuleLogs(rule)} />}
                        {onEditRule && <Tooltip title={t('common.edit')}>
                          <IconButton size="small" onClick={() => onEditRule(rule)}>
                            <i className="ri-edit-line" style={{ fontSize: 14 }} />
                          </IconButton>
                        </Tooltip>}
                        {onDeleteRule && <Tooltip title={t('common.delete')}>
                          <IconButton size="small" color="error" onClick={() => onDeleteRule(rule.pos)}>
                            <i className="ri-delete-bin-line" style={{ fontSize: 14 }} />
                          </IconButton>
                        </Tooltip>}
                      </Box>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 2 }}>
        {t('network.rulesEvaluatedTopBottom')}
      </Typography>
    </>
  )
}
