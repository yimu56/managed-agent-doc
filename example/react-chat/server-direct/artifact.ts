/**
 * `_codebuddy.ai/artifact`：会话产物通知（没有 `id`，不需要应答）。
 *
 * Agent 在沙箱里输出文件（如 PresentFiles 工具展示的文件）并登记完成后，服务端经
 * GET 流下发这条通知，携带登记后的 `artifactId`。页面把它挂成本轮消息的产物卡片，
 * 点击时用 `artifactId` 调控制面 `DescribeSessionArtifactDownloadUrl` 换预签名地址下载：
 *
 * ```json
 * {"jsonrpc":"2.0","method":"_codebuddy.ai/artifact","params":{"sessionId":"…",
 *  "event":"created","artifact":{"type":"media","uri":"agent:///workspace/outputs/报告.md",
 *  "name":"报告.md","artifactId":"0192f3a4-…","size":2048,"persistStatus":"READY",
 *  "sourceTool":"PresentFiles"}}}
 * ```
 */

export const ARTIFACT_METHOD = '_codebuddy.ai/artifact';

/** 解析后的产物通知，字段与页面的 `ArtifactInfo` 相同 */
export interface ArtifactNotice {
    artifactId: string;
    fileName: string;
    size?: number;
}

function pickText(value: unknown): string | undefined {
    return typeof value === 'string' && value ? value : undefined;
}

/**
 * 整理产物通知的 params。
 *
 * - 历史回放帧（`_meta["codebuddy.ai"].mode` 为 `history`，首连 `session/load` 后
 *   全量回放）跳过：那些产物属于历史轮次，挂到本轮消息会错位，历史轮次走
 *   `DescribeMessageEventList` 的 `ARTIFACT` 事件。
 * - 没有 `artifactId` 的帧无法下载，不展示。
 * - 字段残缺的帧直接忽略，不影响对话。
 */
export function parseArtifactNotification(
    params: Record<string, unknown>,
): ArtifactNotice | undefined {
    const meta = params._meta as Record<string, unknown> | undefined;
    if ((meta?.['codebuddy.ai'] as Record<string, unknown> | undefined)?.mode === 'history') {
        return undefined;
    }
    const artifact = params.artifact as Record<string, unknown> | undefined;
    if (artifact === null || typeof artifact !== 'object') {
        return undefined;
    }
    const artifactId = pickText(artifact.artifactId);
    if (!artifactId) {
        return undefined;
    }
    const size =
        typeof artifact.size === 'number' && artifact.size >= 0 ? artifact.size : undefined;
    return {
        artifactId,
        fileName: pickText(artifact.name) ?? artifactId,
        size,
    };
}
