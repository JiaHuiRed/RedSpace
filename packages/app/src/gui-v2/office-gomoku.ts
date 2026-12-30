// 自由五子棋。步序从零开始，偶数手执黑。棋谱也是悔棋、恢复和复盘的唯一依据。
export const size = 15
export const center = (size * size - 1) / 2
const directions = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
]

export function stones(moves: readonly number[]) {
  const board = new Uint8Array(size * size)
  moves.forEach((cell, i) => (board[cell] = (i % 2) + 1))
  return board
}

function offset(cell: number, dx: number, dy: number, step: number) {
  const x = (cell % size) + dx * step
  const y = Math.floor(cell / size) + dy * step
  return x < 0 || y < 0 || x >= size || y >= size ? -1 : y * size + x
}

export function winningLine(board: Uint8Array, last?: number) {
  if (last === undefined || !board[last]) return []
  for (const [dx, dy] of directions) {
    const line = [last]
    for (const side of [-1, 1]) {
      for (let i = 1; i < size; i++) {
        const cell = offset(last, dx, dy, i * side)
        if (board[cell] !== board[last]) break
        line.push(cell)
      }
    }
    if (line.length >= 5) return line
  }
  return []
}

// 枚举经过落点的五连窗口，包含跳三、冲四和边角。成五和必防点优先于所有组合。
function score(board: Uint8Array, cell: number, color: number) {
  let total = 0
  for (const [dx, dy] of directions) {
    for (let start = -4; start <= 0; start++) {
      let count = 0
      for (let i = start; i < start + 5; i++) {
        const value = board[offset(cell, dx, dy, i)]
        if (value === color) count++
        else if (value !== 0) {
          count = 0
          break
        }
      }
      if (count === 4) return 1_000_000
      total += [0, 3, 55, 2200][count]
    }
  }
  return total
}

export function chooseMove(moves: readonly number[]) {
  const board = stones(moves)
  const color = (moves.length % 2) + 1
  let best = -1
  let value = -Infinity
  for (let cell = 0; cell < board.length; cell++) {
    if (board[cell]) continue
    const distance = Math.hypot((cell % size) - 7, Math.floor(cell / size) - 7)
    const next = score(board, cell, color) * 1.1 + score(board, cell, 3 - color) - distance / size
    if (next <= value) continue
    value = next
    best = cell
  }
  return best
}

export function undoRound(moves: readonly number[], first: boolean) {
  const player = first ? 1 : 0
  const count = moves.length - player
  return moves.slice(0, count <= 0 ? moves.length : moves.length - (count % 2 || 2))
}
