import { useLocalSearchParams } from "expo-router";
import Gallery from "../Gallery";
export default function Category() {
  const { scope, refId, title } = useLocalSearchParams<{
    scope: string;
    refId: string;
    title: string;
  }>();
  return <Gallery scope={scope} refId={refId} title={title} />;
}
