# 协作约定

- 游戏代码在 index.html。
- 每次功能改动都在 CHANGELOG.md 的标题下加一条，格式：`- 改了什么`。
- 改完运行可见检查。
- index.html 必须暴露 window.__game 测试接口，改功能时同步维护：
  - state()：返回当前状态，至少含 phase（'title' | 'playing' | 'over'）、score（存活整秒数）、elapsed（毫秒）、speed（当前下落速度，像素/秒）、player（{ x }）。
  - start()：从标题页开始一局。
  - step(ms)：把游戏推进 ms 毫秒，不依赖真实时间。
  - setInvincible(on)：开启后碰撞不结束游戏。
  - setAutoSpawn(on)：关闭后不再随机生成方块。
  - spawnBlock(x)：立即在顶部 x 处生成一个方块。
