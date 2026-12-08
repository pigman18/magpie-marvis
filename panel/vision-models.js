// 占位文件：仓库里保持空列表。
// 插件启动时会写 panel/vision-models.generated.js（本地生成，已 gitignore），
// 面板依次加载这两个同源脚本，后者覆盖前者；不自己发网络请求。
globalThis.MARVIS_VISION_MODELS = []
