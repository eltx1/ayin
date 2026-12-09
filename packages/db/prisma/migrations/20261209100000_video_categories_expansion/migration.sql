-- Broaden creator-selected categories so viewers can browse AYIN by the
-- general topics people expect from a large video platform. Additive only:
-- existing rows and the original ten values are unchanged.
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'COMEDY';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'PODCASTS';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'KIDS_FAMILY';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'FOOD';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'TRAVEL';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'HEALTH_FITNESS';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'BEAUTY_FASHION';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'AUTOS';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'SCIENCE';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'BUSINESS';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'HOWTO_DIY';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'ANIMALS';
ALTER TYPE "VideoCategory" ADD VALUE IF NOT EXISTS 'ARTS_CULTURE';
