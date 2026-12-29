import { useLocalSearchParams } from "expo-router";
import { Page } from "../ui";
import { Site } from "../Site";
export default function Download() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return (
    <Page title="下载资源" scroll={false}>
      <Site path={"/download/cosplay/" + encodeURIComponent(id)} />
    </Page>
  );
}
