-- A reply that offered to draw a picture (drawing.ts): the description the model wrote (or the user's edit of
-- it), the shape, what became of the card (offered, drawn, declined) and, once drawn, the seed, so Draw again
-- makes the same picture. JSON; NULL on every other message. The picture itself is never stored.
ALTER TABLE messages ADD COLUMN drawing TEXT;
