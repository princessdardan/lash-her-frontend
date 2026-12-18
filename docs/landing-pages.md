# Landing pages

After the application and Studio schema are deployed, open **Studio → Pages → Landing Pages**. Create a **Landing Page**, or choose **Founding Membership Landing Page** from the create menu for prefilled salon-opening copy.

1. Set the page title, headline, introduction, and URL slug. For example, `founding-membership` publishes at `/founding-membership`. Slugs must be unique among landing pages; existing website sections are reserved.
2. In **Content → Hero Video (Mux)**, optionally upload or select a video with **Public** playback. Wait for processing to finish and check the preview. The video appears below the introduction and plays when a visitor starts it. **Image** is optional and displays instead when the video is absent, still processing, or lacks public playback. You can also add additional details and search/sharing settings.
3. In **Email Signup**, edit the form heading, description, button label, and confirmation message. Set **Mobile Dock Button Label** to customize the floating link to the form, or leave it blank to use **Sign Up!**. Select the privacy policy to display its link below the form.
4. Preview, then publish. Share the full URL; creating a landing page does not add it to site navigation. Add a link through **Navigation Menu** if needed.

The page requires a full name, email address, and phone number. Name and phone sync to HighLevel with the email address. The initially unchecked consent checkbox applies to marketing emails. It does not charge for or activate a membership. The standard site signup popup is suppressed on published landing-page URLs. The landing form works independently of that popup's enabled state and does not issue its discount offer.

Signups use the existing private marketing-contact pipeline. Each submission stores the canonical source path, the landing page's stable document ID and title in `payload.landingPage`, and permitted UTM attribution. Multiple people can sign up for the same page. Contacts are deduplicated by normalized email; individual submissions and consent events remain auditable. The existing `contact_popup` source/submission type is retained for compatibility with marketing sync and retention. No new database migration is needed. Welcome email delivery follows the configured marketing provider; this template does not create a separate campaign email sequence.

Changing the slug changes the public URL. Old links do not redirect automatically. Update campaign links after a rename. Unpublishing or deleting the document removes the page after revalidation; the server accepts signups only against published content.

The Sanity revalidation webhook must include `landingPage` and `mux.videoAsset` publish/update/delete events. Page changes invalidate the `landingPage` cache tag for both page content and the list used to suppress the global popup. Mux changes invalidate `landingPageVideo` on page content only. The existing page query includes playback metadata, and Mux serves the video directly. The route retains a 30-minute revalidation interval.

Validation:

```sh
env NEXT_PUBLIC_SANITY_DATASET=test NEXT_PUBLIC_SANITY_PROJECT_ID=test-project node --import ./scripts/register-server-only-test.mjs --import tsx --test src/lib/landing-pages/*.test.ts
npx playwright test --config tests/landing-pages.playwright.config.ts
```

The browser suite renders the actual page/form components with a mocked action transport. Service tests cover server-side validation and private persistence inputs. These checks do not prove live Sanity publication, database connectivity, or provider delivery; verify those in the target environment after deployment.
