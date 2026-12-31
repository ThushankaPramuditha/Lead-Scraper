// Every typed word must appear somewhere in the profile, in any order.
export function filterGoLoginProfiles(profiles, search) {
  const words = String(search || "").toLowerCase().split(/\s+/).filter(Boolean);

  if (!words.length) {
    return profiles;
  }

  return profiles.filter((profile) => {
    const text = [profile.name, profile.notes, profile.osLabel]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return words.every((word) => text.includes(word));
  });
}
