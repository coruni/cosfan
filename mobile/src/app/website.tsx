import { useLocalSearchParams } from "expo-router";
import { Page } from "../ui";
import { Site } from "../Site";
const pages = {
  profile: ["个人中心", "/profile"],
  hub: ["任务与关注", "/profile/hub"],
  center: ["消息与积分", "/profile/center"],
  article: ["图集详情", "/article/"],
  privacy: ["隐私政策", "/privacy-policy"],
  agreement: ["用户协议", "/user-agreement"],
};
export default function Website() {
  const { page, id } = useLocalSearchParams<{
    page: keyof typeof pages;
    id?: string;
  }>();
  const [title, path] = Object.hasOwn(pages, page)
    ? pages[page]
    : pages.profile;
  return (
    <Page title={title} scroll={false}>
      <Site
        path={page === "article" ? path + encodeURIComponent(id || "") : path}
      />
    </Page>
  );
}
