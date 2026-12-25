/** Formulas are stored with the first data row as row 1; in a workbook or a CSV with the header first, it is row 2. */
export const shiftRows = (formula: string, dr: number) =>
  formula.replace(/"(?:[^"]|"")*"|(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(])/g, (m, d1, col, d2, row) =>
    m.startsWith('"') ? m : `${d1}${col}${d2}${Math.max(1, Number(row) + dr)}`,
  )
