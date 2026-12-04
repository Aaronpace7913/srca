#!/usr/bin/env bash
# Deploys a branch (default: main) to the live site, about 3-5 minutes. Run in AWS CloudShell:
#   cd ~/srca && bash infra/deploy.sh            # deploy main
#   cd ~/srca && bash infra/deploy.sh my-branch  # deploy another branch
set -euo pipefail
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
APP=srca; ENV=srca-prod; BRANCH=${1:-main}
# Package the requested remote branch as an immutable, timestamped Beanstalk application version.
git fetch -q origin "$BRANCH" && git checkout -q -B "$BRANCH" FETCH_HEAD
BUCKET=$(aws elasticbeanstalk create-storage-location --query S3Bucket --output text)
VER="v$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
rm -f /tmp/srca.zip && zip -qr /tmp/srca.zip . -x '.git/*' 'node_modules/*' 'server/test/*' 'docs/*' '.env' '.env.*' '*.zip'
aws s3 cp /tmp/srca.zip s3://$BUCKET/$APP/$VER.zip >/dev/null
aws elasticbeanstalk create-application-version --application-name $APP --version-label $VER --source-bundle S3Bucket=$BUCKET,S3Key=$APP/$VER.zip >/dev/null
# Move the existing environment to the new version, wait for stability, then verify its public health route.
aws elasticbeanstalk update-environment --environment-name $ENV --version-label $VER >/dev/null
echo "Deploying $VER from $BRANCH ..."
aws elasticbeanstalk wait environment-updated --environment-names $ENV
aws elasticbeanstalk describe-environments --environment-names $ENV --query 'Environments[0].[Status,Health,VersionLabel]' --output text
curl -s https://srcasolomon.org/api/health && echo "  <- live site OK"
