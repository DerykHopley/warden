// How Clerk's own screens (sign-in, the Organization switcher and its Manage screens) look and speak in Warden.
import type { ClerkProvider } from "@clerk/react";
import type { ComponentProps } from "react";

type ProviderProps = ComponentProps<typeof ClerkProvider>;

// They take Warden's tokens, so they follow light and dark with the rest of the page. Clerk mixes shades from these
// with color-mix(); a browser without it keeps Clerk's own. Not mapped: colorDanger and colorWarning (Warden has no
// error colour; severity colours are for severity only) and colorShadow (--shadow is a whole shadow, not a colour).
export const appearance = {
  variables: {
    colorPrimary: "var(--accent)",
    colorPrimaryForeground: "var(--accent-fg)",
    colorForeground: "var(--fg)",
    colorMutedForeground: "var(--muted)",
    colorBackground: "var(--surface)",
    colorMuted: "var(--chip)",
    colorInput: "var(--surface)",
    colorInputForeground: "var(--fg)",
    colorBorder: "var(--line)",
    colorNeutral: "var(--fg)",
    colorRing: "var(--accent)",
    colorSuccess: "var(--ok)",
    fontFamily: "var(--font-body)",
    fontFamilyButtons: "var(--font-body)",
    fontFamilyMono: "var(--font-mono)",
    borderRadius: "var(--radius)",
  },
} satisfies ProviderProps["appearance"];

// A Clerk Organization is a Team in Warden (GLOSSARY.md), so Clerk's English says "Team" wherever it said
// "organization". Keys not set here keep Clerk's English.
export const localization = {
  organizationSwitcher: {
    action__createOrganization: "Create Team",
    action__manageOrganization: "Manage Team",
    action__openOrganizationSwitcher: "Open Team switcher",
    action__closeOrganizationSwitcher: "Close Team switcher",
    membershipListLabel: "Your Teams",
    notSelected: "No Team chosen",
  },
  createOrganization: {
    title: "Create Team",
    formButtonSubmit: "Create Team",
  },
  organizationList: {
    createOrganization: "Create Team",
    action__createOrganization: "Create Team",
  },
  // The choose-organization session task, which Clerk shows inside Warden's sign-in when a session needs a Team
  // (#636). Its other words (Join, Cancel, Name, Sign out) keep Clerk's English.
  taskChooseOrganization: {
    chooseOrganization: {
      title: "Choose a Team",
      subtitle: "Join an existing Team or create a new one",
      subtitle__createOrganizationDisabled: "Join an existing Team",
      action__createOrganization: "Create new Team",
    },
    createOrganization: {
      title: "Set up your Team",
      subtitle: "Enter your Team's details to continue",
      formFieldInputPlaceholder__name: "My Team",
      formFieldInputPlaceholder__slug: "my-team",
    },
    organizationCreationDisabled: {
      title: "You must belong to a Team",
      subtitle: "Ask your Team's Admin for an invitation.",
    },
    alerts: {
      organizationAlreadyExists:
        "A Team already exists for the detected company name ({{organizationName}}) and {{organizationDomain}}. Join by invitation.",
    },
  },
  organizationProfile: {
    navbar: {
      title: "Team",
      description: "Manage your Team.",
    },
    profilePage: {
      successMessage: "The Team has been updated.",
      dangerSection: {
        leaveOrganization: {
          title: "Leave Team",
          messageLine1:
            "Are you sure you want to leave this Team? You will lose access to it and its Warden.",
          successMessage: "You have left the Team.",
        },
        // No deleteOrganization: deleting a Team isn't built (#6), and Organization deletion is turned off in
        // Clerk through `adminDeleteEnabled`, for the instance and on each existing Team (not through the org:admin
        // role's permissions), so Clerk shows no delete. Deleting only the Clerk Organization would leave the Team's
        // Warden data behind.
      },
    },
  },
} satisfies ProviderProps["localization"];
