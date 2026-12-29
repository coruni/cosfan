import { useState } from "react";

import { router, useLocalSearchParams } from "expo-router";
import { Page, Field, Button, useAction } from "../ui";
import { request } from "../api";
export default function Report() {
  const { target, id } = useLocalSearchParams<{ target: string; id: string }>();
  const [reason, edit] = useState("");
  const { run, busy, feedback } = useAction();
  return (
    <Page title="举报">
      <Field
        placeholder="请描述原因"
        value={reason}
        onChangeText={edit}
        multiline
        maxLength={500}
      />
      <Button
        text="提交举报"
        busy={busy}
        onPress={() =>
          run(async () => {
            await request("community", {
              action: "report",
              targetType: target,
              id,
              reason,
            });
            router.back();
            feedback("已提交，可在举报记录查看");
          })
        }
      />
    </Page>
  );
}
