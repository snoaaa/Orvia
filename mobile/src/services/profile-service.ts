import type { AuthenticatedUser } from "@/models/auth";
import { apiClient } from "./api";

export const profileService = {
  async updateDisplayName(fullName: string): Promise<AuthenticatedUser> {
    return apiClient.patch<AuthenticatedUser>("/profile", {
      fullName: fullName.trim(),
    });
  },
};
