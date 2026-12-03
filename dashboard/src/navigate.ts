// A full page load: leaving Warden for another site (GitHub's sign-in), or loading a Warden address afresh. Kept apart
// so a test can see where the page sends the person.
export function goTo(url: string) {
  location.assign(url);
}
