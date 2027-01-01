import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { setStringAsync } from "expo-clipboard";
import { useFeedback } from "../theme";
import { Button, Page, Panel, State, useUi } from "../ui";
import { request } from "../api";
import { useSession } from "../session";
import source from "../downloadWorker.generated";

type Resource = {
  typeLabel?: string;
  type?: string;
  url: string;
  password?: string;
  extractionCode?: string;
};
type Challenge = { id: string; difficulty: number };

// This local document hosts only the packaged worker. All HTTP uses the app session.
function localWorker(challenge: Challenge) {
  const script = JSON.stringify(source).replace(/</g, "\\u003c");
  return {
    html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; worker-src blob:"><script>
 try {
 const worker = new Worker(URL.createObjectURL(new Blob([${script}],{type:"text/javascript"})));
 worker.onmessage = e => {worker.terminate();window.ReactNativeWebView.postMessage(String(e.data))};
 worker.onerror = () => window.ReactNativeWebView.postMessage("error");
 worker.postMessage(${JSON.stringify(challenge)});
 } catch { window.ReactNativeWebView.postMessage("error"); }
 </script>`,
  };
}

function Verification({ id }: { id: string }) {
  const ui = useUi();
  const feedback = useFeedback();
  async function copy(value: string) {
    try {
      if (await setStringAsync(value)) {
        feedback("已复制");
        return;
      }
    } catch {}
    feedback("复制失败，请长按文本复制");
  }
  const [attempt, retry] = useState(0);
  const [error, setError] = useState("");
  const [items, setItems] = useState<Resource[]>();
  const [job, setJob] = useState<{
    source: { html: string };
    finish: (data: string) => void;
  }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const fields = { id, locale: "zh" };
    async function run() {
      const { challenge } = await request<{ challenge: Challenge }>(
        "download-proof",
        { ...fields, action: "challenge" },
        signal,
      );
      if (signal.aborted) return;
      if (
        !challenge ||
        !/^[a-f0-9]{40}$/.test(challenge.id) ||
        !Number.isInteger(challenge.difficulty) ||
        challenge.difficulty < 1 ||
        challenge.difficulty > 32
      )
        throw Error("校验信息无效");
      const nonce = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error("校验超时，请重试")),
          45000,
        );
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(Error("已取消"));
          },
          { once: true },
        );
        setJob({
          source: localWorker({
            id: challenge.id,
            difficulty: challenge.difficulty,
          }),
          finish(data) {
            clearTimeout(timer);
            if (!/^\d+$/.test(data) || !Number.isSafeInteger(Number(data)))
              reject(Error("设备校验失败，请重试"));
            else resolve(Number(data));
          },
        });
      });
      if (signal.aborted) return;
      setJob(undefined);
      const result = await request<{ downloads: Resource[] }>(
        "download-proof",
        { ...fields, challenge: challenge.id, nonce },
        signal,
      );
      if (!Array.isArray(result.downloads)) throw Error("下载信息不完整");
      if (!signal.aborted) setItems(result.downloads);
    }
    void run().catch((e) => {
      if (!signal.aborted) {
        setJob(undefined);
        setError(e.message || "校验失败");
      }
    });
    return () => controller.abort();
  }, [id, attempt]);
  if (error)
    return (
      <State
        error={error}
        retry={() => {
          setError("");
          retry((v) => v + 1);
        }}
      />
    );
  if (!items)
    return (
      <Panel>
        <State />
        <Text style={[ui.muted, { textAlign: "center" }]}>
          正在校验下载权限…
        </Text>
        {job && (
          <View
            pointerEvents="none"
            style={{ position: "absolute", width: 1, height: 1, opacity: 0 }}
          >
            <WebView
              source={job.source}
              originWhitelist={["*"]}
              onShouldStartLoadWithRequest={(r) => r.url === "about:blank"}
              allowFileAccess={false}
              onError={() => job.finish("error")}
              onMessage={(e) => job.finish(e.nativeEvent.data)}
            />
          </View>
        )}
      </Panel>
    );
  if (!items.length) return <State empty="当前账户没有可用的下载资源" />;
  return (
    <>
      <Text style={ui.muted}>
        共 {items.length} 个资源，长按地址或口令即可复制
      </Text>
      {items.map((item, i) => (
        <Panel key={i}>
          <Text style={ui.label}>
            {item.typeLabel || item.type || "下载资源"}
          </Text>
          <Text selectable style={ui.link}>
            {item.url}
          </Text>
          <Button text="复制下载地址" onPress={() => void copy(item.url)} />
          {!!item.password && (
            <>
              <Text selectable style={ui.muted}>
                密码　{item.password}
              </Text>
              <Button
                soft
                text="复制密码"
                onPress={() => void copy(item.password!)}
              />
            </>
          )}
          {!!item.extractionCode && (
            <>
              <Text selectable style={ui.muted}>
                提取码　{item.extractionCode}
              </Text>
              <Button
                soft
                text="复制提取码"
                onPress={() => void copy(item.extractionCode!)}
              />
            </>
          )}
        </Panel>
      ))}
    </>
  );
}
export default function Download() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { account } = useSession();
  return (
    <Page title="下载资源">
      <Verification
        key={JSON.stringify([id, account?.user?.id, account?.user?.isMember])}
        id={id}
      />
    </Page>
  );
}
