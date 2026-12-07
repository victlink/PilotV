"""斐波那契数列计算工具。

提供几种常见实现方式：
- fib(n): 迭代法，返回第 n 项（O(n) 时间，O(1) 空间）
- fib_recursive(n): 递归 + 记忆化，返回第 n 项
- fib_sequence(count): 生成器，依次产出前 count 项

约定：fib(0) = 0, fib(1) = 1。
"""


def fib(n: int) -> int:
    """返回斐波那契数列的第 n 项（迭代实现）。"""
    if not isinstance(n, int):
        raise TypeError("n 必须是整数")
    if n < 0:
        raise ValueError("n 必须是非负整数")

    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a


def fib_recursive(n: int, _memo: dict[int, int] | None = None) -> int:
    """返回斐波那契数列的第 n 项（递归 + 记忆化实现）。"""
    if not isinstance(n, int):
        raise TypeError("n 必须是整数")
    if n < 0:
        raise ValueError("n 必须是非负整数")

    if _memo is None:
        _memo = {0: 0, 1: 1}
    if n not in _memo:
        _memo[n] = fib_recursive(n - 1, _memo) + fib_recursive(n - 2, _memo)
    return _memo[n]


def fib_sequence(count: int):
    """生成斐波那契数列的前 count 项（生成器）。"""
    if not isinstance(count, int):
        raise TypeError("count 必须是整数")
    if count < 0:
        raise ValueError("count 必须是非负整数")

    a, b = 0, 1
    for _ in range(count):
        yield a
        a, b = b, a + b


if __name__ == "__main__":
    print("前 10 项:", list(fib_sequence(10)))
    print("fib(10) =", fib(10))
    print("fib_recursive(10) =", fib_recursive(10))
