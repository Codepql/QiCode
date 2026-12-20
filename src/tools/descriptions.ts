export const BashDescription =
  "在工作目录中执行 Git、项目脚本等 Shell 命令，使用环境中指定的实际 Shell 语法。文件存在性检查用 Glob，按行读取用 ReadFile，搜索用 Grep，编辑用专用工具；不要绕过权限或版本检查。保留退出码和错误信息；仅在用户请求或任务需要时运行相关验证。";

export const ReadFileDescription =
  "按行读取或用 symbol 定位声明。索引是候选位置，编辑前需读取实际源码。省略 limit 时自动分页，续读请去掉 symbol 并使用提示的 offset。";

export const WriteFileDescription =
  "创建或覆盖文本文件。父目录不存在时会自动创建。只有在目标文件内容明确时才使用。";

export const EditFileDescription =
  "替换文件中的精确文本片段。编辑前必须先用 ReadFile 读取该文件，否则工具会拒绝执行。除非明确设置 replace_all，否则目标片段必须只出现一次。";

export const GlobDescription =
  "按照 Glob 模式查找文件。用于查找文件名和路径，不用于搜索文件内部文本。结果会排除常见的依赖和构建目录。";

export const GrepDescription =
  "使用正则表达式搜索文件内容。用 path 和 include 缩小范围。大范围定位可用 output_mode=files_with_matches 或 count，已知目标时用默认模式查看匹配行。";
