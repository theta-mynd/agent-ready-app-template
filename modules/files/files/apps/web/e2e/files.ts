// Files for the specs of pages that have a `FileField` or show a file.
// See "Testing a Domain That Stores Files" in `docs/modules/files.md`.
import { expect, type Locator, type Page } from '@playwright/test';

/** A PNG that the browser can draw. It is 2 pixels wide and 1 pixel high. */
export const PICTURE = {
	name: 'picture.png',
	mimeType: 'image/png',
	buffer: Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGM4IScnJ3cCAAcjAgnukg5ZAAAAAElFTkSuQmCC',
		'base64'
	)
};

/**
 * Picks a file in a `FileField` (`page.getByLabel('Cover')`), and returns when it is uploaded. Until then, the
 * browser does not send the form.
 */
export async function pickFile(field: Locator, file = PICTURE): Promise<void> {
	await field.setInputFiles(file);
	await expect(field.locator('..').getByText(file.name)).toBeVisible();
}

/** The browser opened the link of the image and drew `PICTURE`. An `<img>` with a broken link is visible, too. */
export async function expectPicture(image: Locator): Promise<void> {
	await expect(image).toHaveJSProperty('naturalWidth', 2);
}

/** Until the test ends, S3 does not answer this page. */
export async function stopFiles(page: Page): Promise<void> {
	await page.route(/\/files\/[\w-]{36}\/[\w-]{36}\?/, (route) => route.abort());
}
