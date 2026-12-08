import type { ReactNode } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx'
import { cn } from '@/lib/utils.ts'

/** Radix Select can't hold an empty value: this stands in for `''` ("none", "nowhere"). */
const EMPTY = '__none__'

/**
 * The app's dropdown for forms (docs/stylebook.md#shadcn-components), in place of a native `<select>`: the
 * same look as every other picker, keyboard and screen-reader friendly. An option's value may be `''`. A
 * `<label htmlFor={id}>` names it.
 */
export function FormSelect<V extends string | number>({
  id,
  value,
  onChange,
  options,
  placeholder,
  label,
  className,
  size = 'default',
  disabled,
}: {
  id?: string
  value: V
  onChange(v: NoInfer<V>): void
  options: { value: NoInfer<V>; label: ReactNode }[]
  placeholder?: string
  /** An accessible name when there is no `<label>`. */
  label?: string
  className?: string
  size?: 'sm' | 'default'
  disabled?: boolean
}) {
  const key = (v: V) => (v === '' ? EMPTY : String(v))
  const byKey = new Map(options.map((o) => [key(o.value), o.value]))
  return (
    <Select value={key(value)} onValueChange={(k) => onChange(byKey.get(k) ?? (k as V))} disabled={disabled}>
      <SelectTrigger
        id={id}
        size={size}
        aria-label={label}
        className={cn('w-full min-w-0', size === 'sm' ? 'h-7 text-mini data-[size=sm]:h-7' : 'h-8', className)}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper" align="start">
        {options.map((o) => (
          <SelectItem key={key(o.value)} value={key(o.value)}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
