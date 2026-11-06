package sessionmcp

var connectorOperationLabels = map[string]string{
	"get_me": "查看当前账号", "search_repositories": "搜索仓库", "get_file_contents": "读取文件", "search_code": "搜索代码", "list_branches": "列出分支", "list_commits": "列出提交", "get_commit": "查看提交", "list_issues": "列出议题", "search_issues": "搜索议题", "issue_read": "读取议题", "list_pull_requests": "列出拉取请求", "search_pull_requests": "搜索拉取请求", "pull_request_read": "读取拉取请求", "list_releases": "列出发布版本", "get_latest_release": "查看最新版本", "issue_write": "创建或修改议题", "add_issue_comment": "添加评论", "update_issue_comment": "修改评论", "create_branch": "创建分支", "create_or_update_file": "创建或修改文件", "push_files": "提交文件", "create_pull_request": "创建拉取请求", "update_pull_request": "修改拉取请求", "pull_request_review_write": "提交评审", "merge_pull_request": "合并拉取请求",
	"folders_list": "列出邮件夹", "messages_search": "搜索邮件", "message_get": "阅读邮件", "attachment_download": "下载附件", "message_send": "发送消息", "message_reply": "回复消息", "message_forward": "转发邮件", "message_mark_read": "修改已读状态", "message_move": "移动邮件", "attachment_upload": "上传附件", "operations_get": "查看可用操作", "im_reactions_create": "添加表情回应", "im_reactions_delete": "撤回表情回应",
}
