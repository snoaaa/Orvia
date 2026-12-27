import { LEGAL_URLS } from "@/config/legal";
import { useI18n } from "@/i18n";
import { profileService } from "@/services";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useState } from "react";
import { Alert } from "react-native";
import { useAppSession } from "./app-session-context";

export function useProfileViewModel() {
  const { user, refreshSession } = useAppSession();
  const { translations } = useI18n();

  const [fullNameDraft, setFullNameDraft] = useState<string | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState<string | null>(null);
  const [preferencesDraft, setPreferencesDraft] = useState<string | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);

  const fullName =
    fullNameDraft ?? user?.fullName ?? translations.profile.defaultFullName;
  const nickname =
    nicknameDraft ??
    (user?.fullName
      ? user.fullName.split(" ")[0] || user.fullName
      : translations.profile.defaultNickname);
  const preferences =
    preferencesDraft ?? translations.profile.defaultPreferences;

  const updateProfile = useCallback(async () => {
    const trimmed = fullName.trim();
    if (trimmed.length < 2 || isUpdating) return;
    setIsUpdating(true);
    try {
      await profileService.updateDisplayName(trimmed);
      await refreshSession();
      setFullNameDraft(null);
      Alert.alert(
        translations.profile.profileUpdatedTitle,
        translations.profile.profileUpdatedMessage,
      );
    } catch {
      Alert.alert(
        translations.profile.profileUpdateFailedTitle,
        translations.profile.profileUpdateFailedMessage,
      );
    } finally {
      setIsUpdating(false);
    }
  }, [fullName, isUpdating, refreshSession, translations]);

  const savePreferences = useCallback(() => {}, []);

  const deleteAccount = useCallback(() => {
    Alert.alert(
      translations.profile.deleteAccountTitle,
      translations.profile.deleteAccountMessage,
      [
        { text: translations.profile.deleteAccountCancel, style: "cancel" },
        {
          text: translations.profile.deleteAccountConfirm,
          style: "destructive",
          onPress: () => {
            void WebBrowser.openBrowserAsync(LEGAL_URLS.accountDeletion);
          },
        },
      ],
    );
  }, [translations]);

  return {
    fullName,
    setFullName: setFullNameDraft,
    nickname,
    setNickname: setNicknameDraft,
    preferences,
    setPreferences: setPreferencesDraft,
    isUpdating,
    updateProfile,
    savePreferences,
    deleteAccount,
  };
}
