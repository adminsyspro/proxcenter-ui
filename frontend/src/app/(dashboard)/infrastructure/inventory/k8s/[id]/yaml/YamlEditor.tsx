'use client'
import dynamic from 'next/dynamic'
import { useMemo } from 'react'
import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { yaml } from '@codemirror/lang-yaml'
import K8sLoading from '@/components/k8s/K8sLoading'

// CodeMirror works on the DOM: loaded in the browser only.
const CodeMirror = dynamic(() => import('@uiw/react-codemirror'), { ssr: false, loading: () => <K8sLoading minHeight={200} /> })

/** A YAML editor with line numbers and syntax colours, in the theme's light or dark. */
export function YamlEditor({ value, onChange, height = '55vh', placeholder, label }: {
  value: string
  onChange: (value: string) => void
  height?: string
  placeholder?: string
  label: string
}) {
  const theme = useTheme()
  const extensions = useMemo(() => [yaml()], [])
  return (
    <Box data-testid="yaml-editor" aria-label={label} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, overflow: 'hidden', fontSize: '0.8rem' }}>
      <CodeMirror
        value={value}
        onChange={onChange}
        height={height}
        theme={theme.palette.mode === 'dark' ? 'dark' : 'light'}
        extensions={extensions}
        placeholder={placeholder}
        basicSetup={{ lineNumbers: true, foldGutter: true, highlightActiveLine: true }}
      />
    </Box>
  )
}
