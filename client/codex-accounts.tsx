import { useRpc } from "@getpaseo/plugin/client";
import { copyText, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Linking, Text, View } from "react-native";
import { cancelCodexSignIn, finishCodexSignIn, startCodexSignIn, type CodexSignIn, type CodexSignInMethod } from "../shared/codex-accounts";
import { Button, type Theme } from "./controls";
import { useBoardLanguage } from "./language";
import { wrap } from "./route-editor";

export function AddCodexAccount({ theme, disabled, onAdded }: {
  theme: Theme; disabled: boolean; onAdded: () => Promise<unknown>;
}) {
  const { t } = useBoardLanguage();
  const start = useRpc(startCodexSignIn);
  const finish = useRpc(finishCodexSignIn);
  const cancel = useRpc(cancelCodexSignIn);
  const [name, setName] = useState<string | null>(null);
  const [signIn, setSignIn] = useState<CodexSignIn | null>(null);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const c = theme.colors;
  const locked = disabled || working;

  async function request(action: () => Promise<void>) {
    if (locked) return;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  }
  function prepare(method: CodexSignInMethod) {
    if (!name?.trim()) return;
    void request(async () => setSignIn(await start({ name, method })));
  }

  return <View style={{ gap: 8 }}>
    {name === null ? <View style={wrap}>
      <Button theme={theme} label={t("Codex 계정 추가", "Add Codex account")} disabled={locked} onPress={() => {
        setNotice("");
        setName("");
      }} />
    </View> : <View style={{ gap: 8, padding: 10, borderWidth: 1, borderColor: c.border, borderRadius: 8 }}>
      <Text accessibilityRole="header" style={{ color: c.foreground, fontWeight: "600" }}>
        {t("Codex 계정 추가", "Add Codex account")}
      </Text>
      {signIn ? <Text style={{ color: c.foreground, fontWeight: "600" }}>{name}</Text> : <>
        <TextInput accessibilityLabel={t("계정 이름", "Account name")} placeholder={t("예: 업무용 Codex", "E.g. Work Codex")}
          maxLength={60} editable={!locked} value={name} onChangeText={setName} placeholderTextColor={c.foregroundMuted}
          onSubmitEditing={() => prepare("device")}
          style={{ color: c.foreground, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, borderRadius: 6, padding: 8 }} />
        <Text style={{ color: c.foregroundMuted }}>{t("이 이름이 실행기와 코디네이터 선택에 표시됩니다.", "This name appears in the provider and coordinator pickers.")}</Text>
      </>}
      {signIn?.kind === "device" && <View style={{ gap: 6 }}>
        <Text style={{ color: c.foreground }}>{t("OpenAI에서 사용할 계정으로 로그인하고 이 코드를 입력하세요.", "Sign in to the account you want on OpenAI’s page and enter this code.")}</Text>
        <Text selectable style={{ color: c.foreground, fontSize: 18, fontWeight: "600" }}>{signIn.code}</Text>
        <View style={wrap}>
          <Button theme={theme} label={t("코드 복사", "Copy code")} disabled={locked} onPress={() => void request(async () => {
            await copyText(signIn.code);
            setNotice(t("코드를 복사했습니다.", "Code copied."));
          })} />
        </View>
      </View>}
      {signIn?.kind === "browser" && <Text style={{ color: c.foregroundMuted }}>
        {t("Paseo 호스트의 브라우저에서 로그인하세요.", "Complete sign-in in a browser on the Paseo host.")}
      </Text>}
      {signIn?.kind === "signed-in" && <Text style={{ color: c.foregroundMuted }}>{t("Codex 로그인을 확인했습니다.", "Codex sign-in is confirmed.")}</Text>}
      {signIn && signIn.kind !== "signed-in" && <View style={wrap}>
        <Button theme={theme} label={t("OpenAI 로그인 열기", "Open OpenAI sign-in")} disabled={locked}
          onPress={() => void request(() => Linking.openURL(signIn.url))} />
        <Button theme={theme} label={t("링크 복사", "Copy link")} disabled={locked} onPress={() => void request(async () => {
          await copyText(signIn.url);
          setNotice(t("로그인 링크를 복사했습니다.", "Sign-in link copied."));
        })} />
      </View>}
      <View style={wrap}>
        {signIn ? <Button theme={theme} label={t("로그인 확인 및 추가", "Check sign-in and add")} disabled={locked}
          onPress={() => void request(async () => {
            const result = await finish({ name });
            if (result.kind === "waiting") {
              setNotice(t("OpenAI에서 로그인을 마친 뒤 다시 확인해 주세요.", "Finish signing in with OpenAI, then check again."));
              return;
            }
            setName(null);
            setSignIn(null);
            setNotice(t(`${name} 계정을 추가했습니다.`, `Added ${name}.`));
            await onAdded();
          })} /> : <>
          <Button theme={theme} label={t("기기 코드로 로그인", "Sign in with a device code")} disabled={locked || !name.trim()}
            onPress={() => prepare("device")} />
          <Button theme={theme} label={t("호스트 브라우저로 로그인", "Sign in with the host browser")} disabled={locked || !name.trim()}
            onPress={() => prepare("browser")} />
        </>}
        <Button theme={theme} label={t("취소", "Cancel")} disabled={locked} onPress={() => void request(async () => {
          if (signIn) await cancel({ name });
          setName(null);
          setSignIn(null);
        })} />
      </View>
    </View>}
    {notice && <Text accessibilityLiveRegion="polite" style={{ color: c.foreground }}>{notice}</Text>}
    {error && <Text accessibilityRole="alert" style={{ color: c.statusDanger }}>{error}</Text>}
  </View>;
}
