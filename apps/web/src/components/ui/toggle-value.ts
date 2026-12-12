/** The value after pressing `id`: it goes in or out, and the result keeps the order of `order`. */
export function toggleValue<T>(order: readonly T[], value: readonly T[], id: T): T[] {
  const on = value.includes(id);
  return order.filter((item) => (item === id ? !on : value.includes(item)));
}
