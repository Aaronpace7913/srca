#!/usr/bin/env bash
# Deletes SR&C's AWS resources after INTEX is graded, so nothing keeps using credits.
# Keeps: the domain registration, the Route 53 zone (~$0.50/month) and the budget alert.
set -uo pipefail
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
APP=srca; ENV=srca-prod; DB=srca-db; STACK=srca-vpc; DOMAIN=srcasolomon.org
# Require an explicit destructive confirmation before resolving or changing any resource.
read -rp "This DELETES the website, database and network for $DOMAIN. Type DELETE to continue: " OK
[ "$OK" = "DELETE" ] || { echo "Cancelled."; exit 1; }
ZONE=$(aws route53 list-hosted-zones-by-name --dns-name $DOMAIN --query "HostedZones[?Name=='$DOMAIN.'].Id | [0]" --output text | sed 's#/hostedzone/##')
# Remove aliases before terminating the application so DNS never points at a retired load balancer.
for NAME in $DOMAIN. www.$DOMAIN.; do
  REC=$(aws route53 list-resource-record-sets --hosted-zone-id $ZONE --query "ResourceRecordSets[?Name=='$NAME' && Type=='A'] | [0]" --output json)
  [ "$REC" != "null" ] && aws route53 change-resource-record-sets --hosted-zone-id $ZONE --change-batch "{\"Changes\":[{\"Action\":\"DELETE\",\"ResourceRecordSet\":$REC}]}" >/dev/null && echo "Removed DNS $NAME"
done
# Delete the application tier before its database, secrets, certificate, and network dependencies.
aws elasticbeanstalk terminate-environment --environment-name $ENV >/dev/null 2>&1 && echo "Terminating Beanstalk environment..." && aws elasticbeanstalk wait environment-terminated --environment-names $ENV
aws elasticbeanstalk delete-application --application-name $APP --terminate-env-by-force >/dev/null 2>&1 && echo "Deleted Beanstalk application"
if aws rds describe-db-instances --db-instance-identifier $DB >/dev/null 2>&1; then
  aws rds modify-db-instance --db-instance-identifier $DB --no-deletion-protection --apply-immediately >/dev/null
  aws rds delete-db-instance --db-instance-identifier $DB --skip-final-snapshot --delete-automated-backups >/dev/null && echo "Deleting database..."
  aws rds wait db-instance-deleted --db-instance-identifier $DB
fi
aws secretsmanager delete-secret --secret-id srca/session-secret --force-delete-without-recovery >/dev/null 2>&1 && echo "Deleted session secret"
# The registered domain, hosted zone, and budget alert intentionally remain after this cleanup.
CERT=$(aws acm list-certificates --query "CertificateSummaryList[?DomainName=='$DOMAIN'].CertificateArn | [0]" --output text)
[ "$CERT" != "None" ] && aws acm delete-certificate --certificate-arn $CERT 2>/dev/null && echo "Deleted certificate"
aws cloudformation delete-stack --stack-name $STACK && echo "Deleting network..." && aws cloudformation wait stack-delete-complete --stack-name $STACK
echo "Done. The domain, its DNS zone and the budget alert were kept."
