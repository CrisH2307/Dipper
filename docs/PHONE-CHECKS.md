# Checks on a real phone

The browser tests use a phone's size, touch and user agent, but no real phone. Playwright's WebKit is not Safari on an
iPhone, and no test browser has an on-screen keyboard. So this list is done by hand, once on an iPhone (Safari) and once
on an Android phone (Chrome).

## Before you start

Follow `docs/DEPLOY-MAC.md` to get a link that opens on the phone. Open the same document on the Mac, so you can see both
screens. Use a document with nothing private in it.

## The page fits (B17)

| # | Do this | It is right when |
| --- | --- | --- |
| 1 | Open the link on the phone | The title, the status and Menu are on one line. The status says Live. Nothing scrolls sideways |
| 2 | Tap the text and type a few words | The words show on the Mac |
| 3 | Type until the text is longer than the screen, with the keyboard open | The line you type on stays above the keyboard. The status stays on screen |
| 4 | Close the keyboard, then open it again | The text fills the screen, then makes room again. The caret can be seen |
| 5 | Turn the phone on its side and back, with the keyboard open and closed | The same as 3 and 4. No text under the notch |
| 6 | Tap Menu, then Menu again | All documents and Delete document show, then go. Do not tap Delete unless you mean it |
| 7 | Lock the phone, wait ten seconds, unlock it, type | The words show on the Mac |

## Waking up, and undo (B18)

| # | Do this | It is right when |
| --- | --- | --- |
| 1 | Lock the phone for one minute, unlock it, type | The Mac shows the words within 2 seconds |
| 2 | Go to another app for one minute, come back, type | The same |
| 3 | Switch on flight mode, type a few words, switch it off | The status leaves Live, then comes back by itself, and the words show on the Mac |
| 4 | Type a word, tap Undo, tap Redo | The word goes and comes back on both screens. The keyboard stays open |
| 5 | Open a new document | Undo and Redo are greyed out |

## Keyboards that compose (B19)

| # | Do this | It is right when |
| --- | --- | --- |
| 1 | Type a Vietnamese sentence with the phone's own keyboard while the Mac types at the start of the same document | Both screens show the same text. Every word is there once |

## The last text with no connection (B20)

| # | Do this | It is right when |
| --- | --- | --- |
| 1 | Type a sentence, wait for Live, go to another app, stop Dipper on the Mac, come back and type | The sentence is there, and what you type shows |
| 2 | Start Dipper on the Mac again | The status goes back to Live, and the Mac shows both |

## On the home screen (B21)

This needs the `https://` address: over plain `http` a phone keeps no page for later.

| # | Do this | It is right when |
| --- | --- | --- |
| 1 | iPhone: open a document link in Safari. Follow the hint: Share, then Add to Home Screen | The icon is the blue one with the stars |
| 2 | Android: open a document link in Chrome. Menu, then Add to Home screen or Install | The icon is the blue one with the stars |
| 3 | Open Dipper from the icon while online, and wait for Live | Full screen, with no browser bars. The iPhone shows the document, Android shows the list: open the document from it |
| 4 | Close the app fully, turn flight mode on, open it from the icon, and type | The text is there, and what you type shows |
| 5 | Turn flight mode off | The status goes to Live, and the other screen shows what you typed |

## Results

| Date | Phone and system | Browser | Checks | Result |
| --- | --- | --- | --- | --- |
| | iPhone | Safari | B17, 1 to 7 | not run yet |
| | Android phone | Chrome | B17, 1 to 7 | not run yet |
| | iPhone | Safari | B18, 1 to 5 | not run yet |
| | Android phone | Chrome | B18, 1 to 5 | not run yet |
| | iPhone | Safari | B19, 1 | not run yet |
| | Android phone | Chrome | B19, 1 | not run yet |
| | iPhone | Safari | B20, 1 to 2 | not run yet |
| | Android phone | Chrome | B20, 1 to 2 | not run yet |
| | iPhone | Safari | B21, 1 and 3 to 5 | not run yet |
| | Android phone | Chrome | B21, 2 to 5 | not run yet |
